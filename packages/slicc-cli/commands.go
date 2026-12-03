package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"os"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/ai-ecoverse/slicc-cli/internal/computer"
	"github.com/ai-ecoverse/slicc-cli/internal/execrun"
	"github.com/ai-ecoverse/slicc-cli/internal/follow"
	"github.com/ai-ecoverse/slicc-cli/internal/logging"
	"github.com/ai-ecoverse/slicc-cli/internal/protocol"
	"github.com/ai-ecoverse/slicc-cli/internal/tray"
	"github.com/ai-ecoverse/slicc-cli/internal/ui"
)

type inbound struct {
	typ string
	raw []byte
}

// promptSettleGrace is how long a processing→ready status flip must stand
// unchallenged before `prompt` treats it as the end of the turn.
//
// A live browser leader broadcasts `ready` at the end of every assistant
// MESSAGE, not every turn: a turn that calls a tool goes processing → ready
// (tool call emitted) → processing (tool result fed back) → ready (final
// answer). Exiting on the first flip returned an empty reply while the model
// was still working (observed against a Bedrock cone: 3.3 s, no text, exit 0).
// Any resumed activity — a `processing` status, a content delta, a
// message/tool event — withdraws the candidate; a pending tool call (a
// `tool_use_start` with no `tool_result` yet) blocks it outright, so a slow
// tool cannot outlast the grace window. A real `turn_end` or an error ends
// the turn immediately. Once the leader acks the prompt, only THAT unit's
// status and events count: another unit going `ready` is not this turn
// ending. SLICC_PROMPT_SETTLE overrides the window (tests).
const promptSettleGrace = 2 * time.Second

func promptSettleWindow() time.Duration {
	if v := strings.TrimSpace(os.Getenv("SLICC_PROMPT_SETTLE")); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return promptSettleGrace
}

// abortConfirmBound is how long `prompt` waits, after SIGINT, for the leader
// to confirm the turn and the scoops it started have stopped. The bench
// runner's SIGKILL grace is longer than this (20s) so the confirmation, or
// the failure to get one, is what the process exits with. SLICC_ABORT_CONFIRM
// overrides it (tests).
const abortConfirmBoundDefault = 12 * time.Second

func abortConfirmBound() time.Duration {
	if v := strings.TrimSpace(os.Getenv("SLICC_ABORT_CONFIRM")); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			return d
		}
	}
	return abortConfirmBoundDefault
}

// promptTurn is the turn-completion state machine shared by cmdPrompt's
// dispatch goroutine (which feeds it frames) and its main loop (which decides
// when the turn is over). All fields are guarded by mu.
type promptTurn struct {
	mu            sync.Mutex
	sawProcessing bool
	// seenAgent is set by an agent event for this prompt. A 6.196.0 leader
	// broadcasts processing → ready in a few milliseconds when the prompt is
	// accepted, before the turn emits anything, and only later goes processing
	// again. On a busy bench that second processing arrives after the 2s
	// settle window, so the startup ready exited 0. A ready before any agent
	// event is that blip.
	seenAgent    bool
	pendingTools int
	readyAt      time.Time // non-zero while a processing→ready flip is the candidate end
	// scoopJid is the unit this prompt was delivered to. Empty until an echo,
	// an ack, or a one-cone roster names it.
	//
	// A 6.196.0 leader sends per-unit status immediately and the ack only
	// after the kernel answers. Arming settle on a named `ready` before that
	// bind is what exited 0 in ~5s: the frame belonged to another unit, and
	// the ack arrived too late to take it back.
	scoopJid string
	// sawNamed is set once any status frame carries a scoop id. A leader that
	// names units must not be completed by an unnamed `ready` either: that
	// frame is the displayed unit, which may not be the one running the prompt.
	sawNamed bool
	// boundAuthoritative is set when the id came from the prompt's own echo
	// or ack. A roster guess can be replaced by either; an echo cannot be
	// replaced by a later guess.
	boundAuthoritative bool
	// out is where assistant text is written. Nil means stdout. Tests set a
	// buffer so a foreign unit's deltas can be shown not to leak.
	out io.Writer
	// held stores named frames that arrived before this prompt's unit was
	// known, keyed by scoop. A v10 leader broadcasts every unit's status and
	// events before `user_message_ack`. Applying them early let another
	// scoop's `turn_end` finish the prompt, its `content_delta` leak into
	// stdout, or its `tool_use_start` stick `pendingTools` forever.
	held map[string][]heldFrame
	// resumed is set, under --allsettled, once the turn has ended: the cone's
	// next text starts on a new paragraph instead of running on.
	resumed bool
}

// heldFrame is one named status or agent event waiting for a bind.
type heldFrame struct {
	status string
	event  *protocol.AgentEvent
	when   time.Time
}

// bindScoop remembers the unit this prompt was delivered to (echo or ack).
// A `ready` observed before the bind is dropped: it may belong to another
// unit, and the bound unit sends its own `ready` when its turn ends.
func (p *promptTurn) bindScoop(jid string) {
	p.bindUnit(jid, true)
}

// bindConeGuess uses a one-cone roster when the leader's ack names nobody.
// The echo or ack replaces it.
func (p *promptTurn) bindConeGuess(jid string) {
	p.bindUnit(jid, false)
}

// bindUnit records the prompt's unit and returns the frames to replay for it.
// A roster guess can be replaced by the echo or the ack; those drop every
// other unit's buffer. Replacing a guess resets the turn so the previous
// unit's events do not stick.
func (p *promptTurn) bindUnit(jid string, authoritative bool) []heldFrame {
	if jid == "" {
		return nil
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.scoopJid != "" {
		if !authoritative || p.boundAuthoritative || p.scoopJid == jid {
			return nil
		}
		p.resetLocked()
	}
	p.scoopJid = jid
	if authoritative {
		p.boundAuthoritative = true
	}
	replay := p.held[jid]
	if authoritative {
		p.held = nil
	} else {
		delete(p.held, jid)
	}
	return replay
}

func (p *promptTurn) resetLocked() {
	p.seenAgent = false
	p.sawProcessing = false
	p.readyAt = time.Time{}
	p.pendingTools = 0
}

// take reports whether a frame should be applied now. A named frame for a
// unit we have not authoritatively bound is stored instead.
func (p *promptTurn) take(jid string, frame heldFrame) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if jid == "" || (p.boundAuthoritative && jid == p.scoopJid) || (p.scoopJid == jid && p.scoopJid != "") {
		return true
	}
	if p.scoopJid != "" && p.boundAuthoritative {
		return false
	}
	p.sawNamed = true
	if p.held == nil {
		p.held = map[string][]heldFrame{}
	}
	p.held[jid] = append(p.held[jid], frame)
	return false
}

// activity records resumed work: any candidate end is withdrawn.
func (p *promptTurn) activity() {
	p.mu.Lock()
	p.seenAgent = true
	p.sawProcessing = true
	p.readyAt = time.Time{}
	p.mu.Unlock()
}

func (p *promptTurn) toolStart() {
	p.mu.Lock()
	p.seenAgent = true
	p.pendingTools++
	p.readyAt = time.Time{}
	p.mu.Unlock()
}

func (p *promptTurn) toolResult() {
	p.mu.Lock()
	if p.pendingTools > 0 {
		p.pendingTools--
	}
	p.readyAt = time.Time{}
	p.mu.Unlock()
}

// status returns whether a ready flip became a candidate end.
//
// Only `ready` for the prompt's own unit is an idle end. A named frame
// before that unit is known is remembered, not settled: production leaders
// emit another unit's `ready` before the ack. `initializing` is not success.
func (p *promptTurn) status(scoopStatus, scoopJid string, now time.Time) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	if scoopJid != "" {
		p.sawNamed = true
	}
	if scoopJid != "" && p.scoopJid != scoopJid {
		return false
	}
	// Unnamed status on a leader that also names units is not attributable.
	if p.scoopJid == "" && p.sawNamed {
		return false
	}
	if scoopStatus == protocol.ScoopStatusProcessing {
		p.sawProcessing = true
		p.readyAt = time.Time{}
		return false
	}
	if scoopStatus != protocol.ScoopStatusReady {
		p.readyAt = time.Time{}
		return false
	}
	if !p.sawProcessing || !p.seenAgent {
		return false
	}
	p.readyAt = now
	return true
}

// settled reports whether the candidate end has stood for `grace`, and if
// not, how long the caller should wait before asking again (0 = no candidate).
func (p *promptTurn) settled(now time.Time, grace time.Duration) (bool, time.Duration) {
	p.mu.Lock()
	defer p.mu.Unlock()
	// Named units are on the wire and none of them is known to be ours.
	// Exiting 0 here is the production failure mode. Wait.
	if p.sawNamed && p.scoopJid == "" {
		return false, 0
	}
	if p.readyAt.IsZero() || p.pendingTools > 0 {
		return false, 0
	}
	if remaining := grace - now.Sub(p.readyAt); remaining > 0 {
		return false, remaining
	}
	return true, 0
}

// endForSettle records, under --allsettled, that the turn ended and the
// cone's next text belongs to a later turn.
func (p *promptTurn) endForSettle() {
	p.mu.Lock()
	p.resumed = true
	p.readyAt = time.Time{}
	p.mu.Unlock()
}

func (p *promptTurn) write(text string) {
	w := p.out
	if w == nil {
		w = os.Stdout
	}
	fmt.Fprint(w, text)
}

// applyAgent applies one event already known to belong to this prompt.
// done is a terminal exit.
func (p *promptTurn) applyAgent(ev protocol.AgentEvent) (code int, done bool) {
	switch ev.Type {
	case protocol.AgentContentDelta:
		p.mu.Lock()
		sep := p.resumed
		p.resumed = false
		p.mu.Unlock()
		if sep {
			p.write("\n\n")
		}
		p.write(ev.Text)
		p.activity()
	case protocol.AgentToolUseStart:
		p.toolStart()
	case protocol.AgentToolResult:
		p.toolResult()
	case protocol.AgentMessageStart, protocol.AgentContentDone:
		p.activity()
	case protocol.AgentTurnEnd:
		return 0, true
	case protocol.AgentError:
		errLineAfterStream("%s", ev.Error)
		return 1, true
	}
	return 0, false
}

func (p *promptTurn) applyHeld(frame heldFrame) (int, bool) {
	if frame.event != nil {
		return p.applyAgent(*frame.event)
	}
	if frame.status == protocol.ScoopStatusError {
		errLineAfterStream("the leader reported %s in error", quotedScoop(p.scoopJid))
		return 1, true
	}
	p.status(frame.status, p.scoopJid, frame.when)
	return 0, false
}

func (p *promptTurn) replay(frames []heldFrame) (int, bool) {
	for _, frame := range frames {
		if code, done := p.applyHeld(frame); done {
			return code, true
		}
	}
	return 0, false
}

func (p *promptTurn) bindAndReplay(jid string, authoritative bool) (int, bool) {
	return p.replay(p.bindUnit(jid, authoritative))
}

// ingest is cmdPrompt's frame handler. Named frames wait in per-unit buffers
// until echo, ack, or the single root binds the prompt; only that unit is
// replayed.
func (p *promptTurn) ingest(messageID, typ string, raw []byte, now time.Time) (int, bool) {
	switch typ {
	case protocol.TypeAgentEvent:
		return p.ingestAgent(raw)
	case protocol.TypeStatus:
		return p.ingestStatus(raw, now)
	case protocol.TypeUserMessageEcho:
		return p.ingestEcho(messageID, raw)
	case protocol.TypeUserMessageAck:
		return p.ingestAck(messageID, raw)
	case "scoops.list":
		return p.ingestRoster(raw)
	case protocol.TypeError:
		return p.ingestWireError(raw)
	default:
		return 0, false
	}
}

func (p *promptTurn) ingestAgent(raw []byte) (int, bool) {
	var env protocol.AgentEventEnvelope
	if json.Unmarshal(raw, &env) != nil {
		return 0, false
	}
	frame := heldFrame{event: &env.Event}
	if !p.take(env.ScoopJid, frame) {
		debugLogf("prompt: holding agent_event %s for scoop %q", env.Event.Type, env.ScoopJid)
		return 0, false
	}
	debugLogf("prompt: agent_event %s", env.Event.Type)
	return p.applyAgent(env.Event)
}

func (p *promptTurn) ingestStatus(raw []byte, now time.Time) (int, bool) {
	var s protocol.Status
	if json.Unmarshal(raw, &s) != nil {
		return 0, false
	}
	if !p.take(s.ScoopJid, heldFrame{status: s.ScoopStatus, when: now}) {
		debugLogf("prompt: holding status %s for scoop %q", s.ScoopStatus, s.ScoopJid)
		return 0, false
	}
	if s.ScoopStatus == protocol.ScoopStatusError {
		errLineAfterStream("the leader reported %s in error", quotedScoop(s.ScoopJid))
		return 1, true
	}
	debugLogf("prompt: status %s (scoop %q)", s.ScoopStatus, s.ScoopJid)
	p.status(s.ScoopStatus, s.ScoopJid, now)
	return 0, false
}

func (p *promptTurn) ingestEcho(messageID string, raw []byte) (int, bool) {
	var echo protocol.UserMessageEcho
	if json.Unmarshal(raw, &echo) != nil || echo.MessageID != messageID {
		return 0, false
	}
	debugLogf("prompt: echo names scoop %q", echo.ScoopJid)
	return p.bindAndReplay(echo.ScoopJid, true)
}

func (p *promptTurn) ingestAck(messageID string, raw []byte) (int, bool) {
	if reason, rejected := promptAckRejection(raw, messageID); rejected {
		errLine("prompt", "%s", reason)
		return 1, true
	}
	var ack protocol.UserMessageAck
	if json.Unmarshal(raw, &ack) != nil || ack.MessageID != messageID || ack.State != protocol.AckAccepted {
		return 0, false
	}
	debugLogf("prompt: ack names scoop %q", ack.ScoopJid)
	return p.bindAndReplay(ack.ScoopJid, true)
}

func (p *promptTurn) ingestRoster(raw []byte) (int, bool) {
	jid, ok := soleConeJid(raw)
	if !ok {
		return 0, false
	}
	debugLogf("prompt: roster names cone %q", jid)
	return p.bindAndReplay(jid, false)
}

func (p *promptTurn) ingestWireError(raw []byte) (int, bool) {
	var e struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(raw, &e)
	errLineAfterStream("%s", e.Error)
	return 1, true
}

// soleConeJid returns the only root in a `scoops.list` frame.
//
// A root is `parentId: null`. An absent `parentId` is not a root: a follower
// must not invent one (#2358 stage 3). Two roots is not a guess.
func soleConeJid(raw []byte) (string, bool) {
	var msg struct {
		Scoops []struct {
			Jid    string          `json:"jid"`
			Parent json.RawMessage `json:"parentId"`
		} `json:"scoops"`
	}
	if json.Unmarshal(raw, &msg) != nil {
		return "", false
	}
	cone := ""
	for _, scoop := range msg.Scoops {
		if scoop.Jid == "" || !rosterRoot(scoop.Parent) {
			continue
		}
		if cone != "" && cone != scoop.Jid {
			return "", false
		}
		cone = scoop.Jid
	}
	if cone == "" {
		return "", false
	}
	return cone, true
}

func rosterRoot(parent json.RawMessage) bool {
	return len(parent) > 0 && string(parent) == "null"
}

func quotedScoop(jid string) string {
	if jid == "" {
		return "the conversation"
	}
	return jid
}

// promptAckRejection reads a `user_message_ack` frame for the prompt sent as
// messageID and reports whether the leader rejected it, with the reason to
// print. Anything else keeps the prompt waiting: an accepted ack, another
// message's ack, an unknown state, or an undecodable frame.
func promptAckRejection(raw []byte, messageID string) (string, bool) {
	var ack protocol.UserMessageAck
	if json.Unmarshal(raw, &ack) != nil || ack.MessageID != messageID {
		return "", false
	}
	switch ack.State {
	case protocol.AckRejected:
		if ack.Code == protocol.AckCodeSevenRequired {
			// The leader's own text says what to do; name the cause first so a
			// script can tell it from a transient refusal.
			if ack.Error == "" {
				return "the leader requires SLICC 7", true
			}
			return "the leader requires SLICC 7: " + ack.Error, true
		}
		if ack.Error == "" {
			return "the leader rejected the prompt", true
		}
		return "the leader rejected the prompt: " + ack.Error, true
	case protocol.AckAccepted:
		debugLogf("prompt: leader accepted the prompt (scoop %q)", ack.ScoopJid)
	default:
		debugLogf("prompt: ignoring user_message_ack state %q", ack.State)
	}
	return "", false
}

// cmdPrompt streams the leader's next assistant turn to stdout, then exits.
// With allSettledQuiet > 0 it keeps streaming the cone's later turns and exits
// only once every unit has been idle for that long (--allsettled).
func cmdPrompt(ctx context.Context, joinURL, text string, allSettledQuiet time.Duration) int {
	messageID := newID()
	done := make(chan int, 1)
	finish := func(code int) {
		select {
		case done <- code:
		default:
		}
	}
	turn := &promptTurn{}
	var all *allSettled
	if allSettledQuiet > 0 {
		all = newAllSettled(allSettledQuiet, time.Now())
	}
	// kick wakes the main loop to re-evaluate the settle timer; buffered so the
	// dispatch goroutine never blocks on it.
	kick := make(chan struct{}, 1)
	wake := func() {
		select {
		case kick <- struct{}{}:
		default:
		}
	}
	// stopping is set once SIGINT asks the leader to abort. acked fires when
	// that leader says the turn, and the scoops it owned, have stopped.
	// A turn that happens to finish in the same moment must not exit 0, and
	// must not consume the single-slot `done` channel ahead of the ack.
	var stopping atomic.Bool
	acked := make(chan struct{}, 1)
	handler := func(typ string, raw []byte) {
		if typ == protocol.TypeAbortAck && stopping.Load() {
			select {
			case acked <- struct{}{}:
			default:
			}
			return
		}
		now := time.Now()
		if all != nil {
			all.observe(typ, raw, now)
		}
		if code, done := turn.ingest(messageID, typ, raw, now); done {
			if all != nil && code == 0 {
				// The turn ended; its scoops may not have. Wait for all of them.
				all.turnEnded()
				turn.endForSettle()
				wake()
				return
			}
			finish(code)
			return
		}
		wake()
	}

	conn, err := dialAndSend(
		func() (*tray.Conn, error) {
			return tray.Dial(ctx, joinURL, tray.Options{OnMessage: handler, Logf: debugLogf, LogWanted: diagLogger.EnabledAt})
		},
		func(conn *tray.Conn) error {
			return conn.SendJSON(protocol.UserMessage{
				Type: "user_message", Text: text, MessageID: messageID,
			})
		},
	)
	if err != nil {
		errLine("prompt", "%s", err)
		var dialErr *dialFailed
		if errors.As(err, &dialErr) {
			reportRuntimeError("dial", err)
		}
		return 1
	}
	defer conn.Close()

	return waitPromptTurn(ctx, conn, turn, all, done, kick, acked, &stopping)
}

// waitPromptTurn runs until the turn settles, the leader confirms an abort, or
// the connection drops. Extracted from cmdPrompt so the SIGINT/ack path does
// not push that function over the gocognit ceiling.
func waitPromptTurn(
	ctx context.Context,
	conn *tray.Conn,
	turn *promptTurn,
	all *allSettled,
	done <-chan int,
	kick <-chan struct{},
	acked <-chan struct{},
	stopping *atomic.Bool,
) int {
	grace := promptSettleWindow()
	settle := time.NewTimer(time.Hour)
	settle.Stop()
	defer settle.Stop()
	// Stopped until SIGINT, same shape as `settle`: a nil channel cannot be
	// selected, and Reset arms it for the confirm bound.
	confirmTimer := time.NewTimer(time.Hour)
	confirmTimer.Stop()
	defer confirmTimer.Stop()
	confirm := confirmTimer.C
	// Drain a tick that won the race with Stop, so the first select does not
	// treat a disarmed timer as "the leader did not confirm".
	select {
	case <-confirm:
	default:
	}
	confirm = nil
	interrupt := ctx.Done()
	for {
		select {
		case code := <-done:
			if stopping.Load() {
				continue
			}
			fmt.Println()
			return code
		case <-conn.Done():
			if stopping.Load() {
				errLine("prompt", "the leader did not confirm the turn stopped")
				return 1
			}
			errLineAfterStream("connection closed before the turn completed")
			return 1
		case <-interrupt:
			// One SIGINT. Leave the connection up until the leader confirms,
			// or the bound passes: closing here used to drop the abort before
			// the leader read it, and the cone kept spending.
			interrupt = nil
			stopping.Store(true)
			if err := conn.SendJSON(protocol.Abort{Type: "abort"}); err != nil {
				errLine("prompt", "could not tell the leader to stop: %s", err)
				return 1
			}
			confirmTimer.Reset(abortConfirmBound())
			confirm = confirmTimer.C
		case <-acked:
			fmt.Println()
			return 130
		case <-confirm:
			errLine("prompt", "the leader did not confirm the turn stopped")
			return 1
		case <-kick:
		case <-settle.C:
		}
		if stopping.Load() {
			continue
		}
		if wait, finished := nextSettleCheck(turn, all, time.Now(), grace); finished {
			fmt.Println()
			return 0
		} else if wait > 0 {
			settle.Stop()
			settle.Reset(wait)
		}
	}
}

// nextSettleCheck decides whether the prompt is over. Without --allsettled
// that is the turn settling. With it, a settled turn only marks the turn
// ended, and the prompt waits for every unit to be quiet for the period.
func nextSettleCheck(turn *promptTurn, all *allSettled, now time.Time, grace time.Duration) (time.Duration, bool) {
	ok, wait := turn.settled(now, grace)
	if all == nil {
		return wait, ok
	}
	if ok {
		all.turnEnded()
		turn.endForSettle()
	}
	allOK, allWait := all.settled(now)
	if allOK {
		return 0, true
	}
	switch {
	case wait > 0 && allWait > 0:
		return min(wait, allWait), false
	case wait > 0:
		return wait, false
	default:
		return allWait, false
	}
}

// readPipedStdinBase64 reads piped stdin when present (non-TTY) and returns
// base64-encoded bytes for exec.request. When the command itself was read from
// stdin via "-" / "@-", readTextArg already consumed stdin and this returns "".
func readPipedStdinBase64(r io.Reader) (string, error) {
	if f, ok := r.(*os.File); ok {
		st, err := f.Stat()
		if err != nil {
			return "", err
		}
		if st.Mode()&os.ModeCharDevice != 0 {
			return "", nil
		}
	}
	b, err := io.ReadAll(r)
	if err != nil {
		return "", err
	}
	if len(b) == 0 {
		return "", nil
	}
	return base64.StdEncoding.EncodeToString(b), nil
}

// cmdExec runs a command in the leader's shell, streaming stdout/stderr, then exits.
func cmdExec(ctx context.Context, joinURL, command string) int {
	requestID := newID()
	done := make(chan int, 1)
	finish := func(code int) {
		select {
		case done <- code:
		default:
		}
	}
	handler := func(typ string, raw []byte) {
		switch typ {
		case protocol.TypeExecChunk:
			var ch protocol.ExecChunk
			if json.Unmarshal(raw, &ch) != nil || ch.RequestID != requestID {
				return
			}
			data, err := base64.StdEncoding.DecodeString(ch.Data)
			if err != nil {
				return
			}
			if ch.Stream == protocol.StreamStderr {
				os.Stderr.Write(data)
			} else {
				os.Stdout.Write(data)
			}
		case protocol.TypeExecResponse:
			var r protocol.ExecResponse
			if json.Unmarshal(raw, &r) != nil || r.RequestID != requestID {
				return
			}
			if r.Error != "" {
				errLine("exec", "%s", r.Error)
			}
			finish(r.ExitCode)
		}
	}

	req := protocol.ExecRequest{
		Type: "exec.request", RequestID: requestID, Command: command,
	}
	if stdin, err := readPipedStdinBase64(os.Stdin); err != nil {
		errLine("exec", "reading stdin: %s", err)
		return 1
	} else if stdin != "" {
		req.Stdin = stdin
	}
	conn, err := dialAndSend(
		func() (*tray.Conn, error) {
			return tray.Dial(ctx, joinURL, tray.Options{OnMessage: handler, Logf: debugLogf, LogWanted: diagLogger.EnabledAt})
		},
		func(conn *tray.Conn) error { return conn.SendJSON(req) },
	)
	if err != nil {
		errLine("exec", "%s", err)
		var dialErr *dialFailed
		if errors.As(err, &dialErr) {
			reportRuntimeError("dial", err)
		}
		return 1
	}
	defer conn.Close()

	select {
	case code := <-done:
		return code
	case <-conn.Done():
		errLine("exec", "connection closed")
		return 1
	case <-ctx.Done():
		// Ctrl+C: ask the leader to interrupt the command, then wait briefly.
		_ = conn.SendJSON(protocol.ExecSignal{Type: "exec.signal", RequestID: requestID, Signal: "SIGINT"})
		select {
		case code := <-done:
			return code
		case <-conn.Done():
			return 130
		case <-time.After(5 * time.Second):
			return 130
		}
	}
}

// cmdWatch connects as a passive follower and tails the leader's agent output
// for a scoop (default the cone) to stdout — content deltas as they stream, a
// blank line at each turn boundary — until interrupted. It sends nothing to the
// leader and never completes on its own: a read-only `tail -f` on what the agent
// is doing, reconnecting with backoff so it survives leader reloads.
func cmdWatch(ctx context.Context, joinURL, scoopJid string, plain bool) int {
	what := "the leader's agent output"
	if scoopJid != "" {
		what = fmt.Sprintf("scoop %q", scoopJid)
	}
	consoleMode, outMode := watchModes(outputMode(os.Stderr, plain), outputMode(os.Stdout, plain))
	r := watchRender{console: newConsole("slicc watch", consoleMode), out: outMode}
	r.console.Line(ui.KindInfo, "tailing %s (Ctrl+C to stop)", what)
	r.console.Start()
	defer printSessionSummary(r.console)
	join := newJoinURLState(joinURL)
	backoff := time.Second
	failures := 0
	for {
		if ctx.Err() != nil {
			return 0
		}
		join.beginAttempt()
		r.console.Update(func(s *ui.Status) { s.State = ui.StateConnecting; s.Attempt = failures })
		clean, err := watchOnce(ctx, join.current(), scoopJid, r, join.onTrayJoinURLChanged)
		if ctx.Err() != nil {
			return 0
		}
		if clean {
			failures = 0
			backoff = time.Second
		} else {
			var resetBackoff bool
			failures, resetBackoff = join.recordReconnectFailure(failures, err)
			if resetBackoff {
				backoff = time.Second
			}
			if err != nil {
				r.console.Line(ui.KindError, "%s", err)
				reportRuntimeError("watch", err)
			}
			if failures >= 20 {
				r.console.Line(ui.KindError, "giving up after 20 failed attempts")
				return 1
			}
		}
		r.console.Update(retrying(failures, backoff))
		r.console.Note(ui.KindInfo, "reconnecting in %s…", backoff)
		if !sleepCtx(ctx, backoff) {
			return 0
		}
		backoff = minDuration(backoff*2, 30*time.Second)
	}
}

// watchRender carries `watch`'s two output surfaces: the status console on
// stderr and the resolved styling for the agent stream on stdout.
type watchRender struct {
	console *ui.Console
	out     ui.Mode
}

func watchOnce(
	ctx context.Context,
	joinURL, scoopJid string,
	r watchRender,
	onJoinURLChanged func(string),
) (clean bool, err error) {
	sawProcessing := false
	// Empty scoopJid = no filter (tail whatever the leader broadcasts).
	inScoop := func(js string) bool { return scoopJid == "" || js == scoopJid }
	handler := func(typ string, raw []byte) {
		switch typ {
		case protocol.TypeUserMessageEcho:
			// The human's prompt, echoed to followers — render it so the CLI
			// shows the same thread as the browser.
			var m protocol.UserMessageEcho
			if json.Unmarshal(raw, &m) == nil && inScoop(m.ScoopJid) {
				fmt.Printf("\n%s\n", r.out.Paint(ui.StyleBold, "> "+m.Text))
			}
		case protocol.TypeAgentEvent:
			var env protocol.AgentEventEnvelope
			if json.Unmarshal(raw, &env) == nil && inScoop(env.ScoopJid) {
				printWatchEvent(env.Event, r)
			}
		case protocol.TypeStatus:
			var s protocol.Status
			if json.Unmarshal(raw, &s) != nil {
				return
			}
			// Live browser floats emit no turn_end; a processing→ready flip is
			// the turn boundary, so separate turns with a newline there too.
			if s.ScoopStatus == protocol.ScoopStatusProcessing {
				sawProcessing = true
			} else if sawProcessing {
				sawProcessing = false
				fmt.Println()
			}
		}
	}
	conn, dialErr := tray.Dial(ctx, joinURL, tray.Options{
		OnMessage:        handler,
		OnActivity:       r.console.Beat,
		OnLinkDiag:       linkDiagCounter(r.console),
		OnJoinURLChanged: onJoinURLChanged,
		Logf:             debugLogf,
		LogWanted:        diagLogger.EnabledAt,
	})
	if dialErr != nil {
		return false, dialErr
	}
	defer conn.Close()
	r.console.Update(markConnected)
	r.console.Line(ui.KindOk, "connected")
	select {
	case <-ctx.Done():
		return true, nil
	case <-conn.Done():
		r.console.Update(func(s *ui.Status) { s.State = ui.StateOffline })
		r.console.Line(ui.KindWarn, "connection closed")
		return true, nil
	}
}

// printWatchEvent renders one agent event the way the browser thread shows it:
// assistant text inline, tool calls + a short result on their own lines, errors
// through the status console. Unmodeled event types are silently skipped.
//
// The glyphs are literal rather than mode-dependent: the stream is a transcript
// other tools grep, so only color varies with the terminal.
func printWatchEvent(ev protocol.AgentEvent, r watchRender) {
	switch ev.Type {
	case protocol.AgentContentDelta:
		fmt.Print(ev.Text)
	case protocol.AgentToolUseStart:
		fmt.Printf("\n%s%s\n",
			r.out.Paint(ui.StyleBoldCyan, "⚙ "+ev.ToolName),
			r.out.Paint(ui.StyleDim, compactArgs(ev.ToolInput)))
	case protocol.AgentToolResult:
		mark, style := "↳", ui.StyleDim
		if ev.IsError != nil && *ev.IsError {
			mark, style = "↳ ✗", ui.StyleRed
		}
		fmt.Println(r.out.Paint(style, fmt.Sprintf("%s %s", mark, truncateOneLine(ev.Result, 200))))
	case protocol.AgentTurnEnd:
		fmt.Println()
	case protocol.AgentError:
		r.console.Line(ui.KindError, "%s", ev.Error)
	}
}

// compactArgs renders a tool's JSON input as a single truncated line for the
// `⚙ tool …` header ("" when absent or unparseable).
func compactArgs(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var buf bytes.Buffer
	if json.Compact(&buf, raw) != nil {
		return ""
	}
	return " " + truncateOneLine(buf.String(), 160)
}

// truncateOneLine collapses whitespace runs to single spaces and caps the length
// at limit runes (so a multibyte char is never split), appending an ellipsis.
func truncateOneLine(s string, limit int) string {
	s = strings.Join(strings.Fields(s), " ")
	r := []rune(s)
	if len(r) <= limit {
		return s
	}
	return string(r[:limit]) + "…"
}

// nativeComputer is the launcher half of `follow --computer`: the headless
// Sliccstart holding this Mac's screen, plus the token that tells the leader it
// and this CLI are one machine.
//
// Every method tolerates a nil receiver, so the follow loop calls them
// unconditionally instead of guarding each site — the common case is that no
// launcher was asked for at all.
type nativeComputer struct {
	pairID  string
	session *computer.Session
}

// pair is the `hello.pairId` this CLI advertises; empty when no launcher runs,
// which leaves the leader nothing to fold.
func (n *nativeComputer) pair() string {
	if n == nil {
		return ""
	}
	return n.pairID
}

func (n *nativeComputer) Stop() {
	if n == nil || n.session == nil {
		return
	}
	n.session.Stop()
}

// retarget moves the launcher to a replacement tray. A failure is reported and
// survived, never fatal: this CLI is already connected to the new leader, and
// dropping the whole session because the screen half could not follow would be
// a worse outcome than exec-only.
//
// In the background, because this runs on the CLI's own dial path (the
// supersede hop) and a relaunch now waits for the launcher to attach — holding
// the CLI's reconnect hostage to the screen half would invert their priority.
// Session.Retarget serialises overlapping hops itself.
func (n *nativeComputer) retarget(ctx context.Context, console *ui.Console, joinURL string) {
	if n == nil || n.session == nil {
		return
	}
	go func() {
		if err := n.session.Retarget(ctx, joinURL); err != nil && ctx.Err() == nil {
			console.Line(ui.KindWarn, "native screen capture did not follow the tray move: %s", err)
		}
	}()
}

// startComputerFollower brings up the Sliccstart half of `--computer`.
//
// The returned code is non-zero only for `--computer=require`: plain
// `--computer` is a request, not a precondition, so a Mac without the launcher
// still follows as an ordinary exec target rather than refusing to connect.
func startComputerFollower(
	ctx context.Context,
	console *ui.Console,
	joinURL string,
	fa followArgs,
) (*nativeComputer, int) {
	if fa.computer == computer.ModeOff {
		return nil, 0
	}
	pairID, err := computer.NewPairID()
	if err != nil {
		return nil, computerUnavailable(console, fa.computer, err)
	}

	// Ask for both TCC grants now, while the human is still watching the
	// terminal. Left lazy, the first prompt lands on whichever
	// `computer screenshot` the agent runs, and the turn stalls on a dialog
	// nobody is looking at.
	console.Line(ui.KindInfo, "starting native screen capture via Sliccstart…")
	grants, err := computer.Preflight(ctx)
	if err != nil {
		return nil, computerUnavailable(console, fa.computer, err)
	}
	console.Line(ui.KindInfo, "macOS permissions — %s", grants.Summary())
	if !grants.Complete() {
		// Not fatal even under =require: the grant can be given from System
		// Settings while this session runs, and the follower re-asks on its
		// next capture. Refusing here would strand a session over a checkbox.
		console.Line(ui.KindWarn,
			"grant the missing permission to Sliccstart in System Settings ▸ Privacy & Security, then retry the failing action")
	}

	session, err := computer.Start(ctx, computer.Options{
		JoinURL: joinURL,
		PairID:  pairID,
		Logf:    debugLogf,
		OnExit: func(reason string) {
			// Past startup, so never fatal even under =require: the exec half is
			// still serving the leader and killing it would lose more than the
			// screen. Say so, rather than let the capability vanish silently.
			console.Line(ui.KindWarn, "native screen capture stopped (%s) — continuing without it", reason)
		},
	})
	if err != nil {
		return nil, computerUnavailable(console, fa.computer, err)
	}
	// Start only returns once the launcher reports it has reached the leader,
	// so "attached" here is a fact, not a hope.
	console.Line(ui.KindOk, "native screen capture attached — drive it with: computer add ssh <this follower>")
	return &nativeComputer{pairID: pairID, session: session}, 0
}

func computerUnavailable(console *ui.Console, mode computer.Mode, err error) int {
	if mode == computer.ModeRequire {
		console.Line(ui.KindError, "--computer=require: %s", err)
		return 1
	}
	console.Line(ui.KindWarn, "continuing without native screen capture: %s", err)
	return 0
}

// cmdFollow stays connected and runs leader-issued commands locally through the
// given runner argv, reconnecting with backoff. An empty runner means the leader
// gets no exec on this box.
func cmdFollow(ctx context.Context, joinURL string, fa followArgs) int {
	if fa.badComputerArg != "" {
		errLine("follow", "unknown --computer value %q (use --computer or --computer=require)", fa.badComputerArg)
		return 2
	}
	// Eval mode: spawn the REPL ONCE, before connecting, so a missing binary
	// fails fast. The session outlives individual connections — REPL state
	// survives reconnects.
	var eval *execrun.EvalSession
	if fa.eval {
		if len(fa.runner) == 0 {
			errLine("follow --eval", "missing REPL runner (e.g. follow --eval python -i)")
			return 2
		}
		var err error
		eval, err = execrun.StartEval(execrun.EvalOptions{Runner: fa.runner, Quiet: fa.evalQuiet})
		if err != nil {
			errLine("follow --eval", "starting %s: %s", strings.Join(fa.runner, " "), err)
			return 1
		}
		defer eval.Close()
	}
	console := newConsole("slicc follow", outputMode(os.Stderr, fa.plain))
	printFollowBanner(console, fa)
	console.Update(func(s *ui.Status) { s.Peer = followPeer(console.Mode(), fa.runner) })
	console.Start()
	defer printSessionSummary(console)

	// The launcher comes up BEFORE the first dial so both halves of the pair
	// reach the leader together — a follower that appears mid-turn is a roster
	// change the agent has already read past.
	native, code := startComputerFollower(ctx, console, joinURL, fa)
	if code != 0 {
		return code
	}
	if native != nil {
		defer native.Stop()
	}

	join := newJoinURLState(joinURL)
	backoff := time.Second
	failures := 0
	for {
		if ctx.Err() != nil {
			return 0
		}
		join.beginAttempt()
		console.Update(func(s *ui.Status) { s.State = ui.StateConnecting; s.Attempt = failures })
		onJoinURLChanged := func(next string) {
			join.onTrayJoinURLChanged(next)
			// The launcher holds the OLD join URL, so a superseded tray would
			// strand it on a leader that no longer exists while this CLI
			// happily follows the replacement.
			native.retarget(ctx, console, next)
		}
		connected, err := followOnce(ctx, join.current(), fa.runner, native.pair(), eval, console, onJoinURLChanged)
		if ctx.Err() != nil {
			return 0
		}
		if connected {
			failures = 0
			backoff = time.Second
		} else {
			var resetBackoff bool
			failures, resetBackoff = join.recordReconnectFailure(failures, err)
			if resetBackoff {
				backoff = time.Second
			}
			if err != nil {
				console.Line(ui.KindError, "%s", err)
				reportRuntimeError("follow", err)
			}
			if failures >= 20 {
				console.Line(ui.KindError, "giving up after 20 failed attempts")
				return 1
			}
		}
		console.Update(retrying(failures, backoff))
		console.Note(ui.KindInfo, "reconnecting in %s…", backoff)
		if !sleepCtx(ctx, backoff) {
			return 0
		}
		backoff = minDuration(backoff*2, 30*time.Second)
	}
}

func followOnce(
	ctx context.Context,
	joinURL string,
	runner []string,
	pairID string,
	eval *execrun.EvalSession,
	console *ui.Console,
	onJoinURLChanged func(string),
) (connected bool, err error) {
	// Connection-scoped context: cancelled on ANY return (disconnect, ctx done),
	// so a leader-issued command that's still running is killed with the
	// connection instead of surviving on the follower's machine across reconnects.
	connCtx, cancel := context.WithCancel(ctx)
	defer cancel()

	msgCh := make(chan inbound, 256)

	var caps *protocol.Capabilities
	if len(runner) > 0 {
		caps = &protocol.Capabilities{Exec: true}
	}

	conn, dialErr := tray.Dial(connCtx, joinURL, tray.Options{
		Capabilities:     caps,
		Motd:             followMotd(runner, eval != nil),
		PairID:           pairID,
		Logf:             debugLogf,
		LogWanted:        diagLogger.EnabledAt,
		OnActivity:       console.Beat,
		OnLinkDiag:       linkDiagCounter(console),
		OnJoinURLChanged: onJoinURLChanged,
		OnMessage: func(typ string, raw []byte) {
			select {
			case msgCh <- inbound{typ: typ, raw: raw}:
			default: // shed load rather than block the read goroutine
			}
		},
	})
	if dialErr != nil {
		return false, dialErr
	}
	defer conn.Close()
	execLog := console.LineWriter(ui.KindExec)
	var session *follow.Session
	if eval != nil {
		session = follow.NewEvalSession(conn, eval, execLog)
	} else {
		session = follow.NewSession(conn, runner, execLog)
	}
	console.Update(markConnected)
	console.Line(ui.KindOk, "connected")

	for {
		select {
		case <-ctx.Done():
			return true, nil
		case <-conn.Done():
			console.Update(func(s *ui.Status) { s.State = ui.StateOffline })
			console.Line(ui.KindWarn, "connection closed")
			return true, nil
		case m := <-msgCh:
			if m.typ == protocol.TypeExecRequest && caps != nil {
				console.Update(func(s *ui.Status) { s.Execs++ })
			}
			session.Handle(connCtx, m.typ, m.raw)
		}
	}
}

// --- presentation ------------------------------------------------------------

// newConsole builds the stderr status console for a long-running verb.
func newConsole(tag string, mode ui.Mode) *ui.Console {
	return ui.New(os.Stderr, ui.Options{
		Mode:  mode,
		Tag:   tag,
		Width: func() int { return ui.Width(os.Stderr, os.LookupEnv) },
	})
}

// watchModes resolves `watch`'s two surfaces. The status bar owns the last line
// of the terminal, which only works while nothing else writes there — and
// `watch` streams the agent transcript to stdout in partial lines (a
// content_delta rarely ends at a line boundary). So when stdout is a terminal
// too, the transcript wins: the console keeps its colors and drops the bar.
func watchModes(console, out ui.Mode) (ui.Mode, ui.Mode) {
	if out.Sticky {
		console.Sticky = false
	}
	return console, out
}

// outputMode resolves how much decoration f can take, with --plain as an
// override.
func outputMode(f *os.File, plain bool) ui.Mode {
	if plain {
		return ui.Mode{}
	}
	return stickyUnlessLogging(ui.Detect(f, os.LookupEnv), diagLogger)
}

// stickyUnlessLogging drops the bar while the diagnostic logger is emitting.
// diagLogger writes to stderr on its own — `tray` logs its retries and ICE
// transitions there — and the bar can only own the last row while nothing else
// writes to it. Turned up (SLICC_DEBUG=1, SLICC_LOG_LEVEL=…), a record would land
// on the bar's row and every later erase would target the wrong line. Debugging
// wants the full record stream anyway, so the records win and the bar steps
// aside; the status lines keep their colors.
func stickyUnlessLogging(mode ui.Mode, diag *logging.Logger) ui.Mode {
	if diag.Enabled() {
		mode.Sticky = false
	}
	return mode
}

// errLine writes a one-shot verb's fatal stderr line — red on an interactive
// terminal, and the same text as always when redirected. The one-shot verbs
// (`prompt`, `exec`) get no status bar: they are pipeline citizens whose stdout
// is the payload.
func errLine(verb, format string, args ...any) {
	mode := outputMode(os.Stderr, false)
	msg := fmt.Sprintf("slicc %s: %s", verb, fmt.Sprintf(format, args...))
	fmt.Fprintln(os.Stderr, mode.Paint(ui.StyleRed, msg))
}

// errLineAfterStream is errLine preceded by a blank line, for a failure that
// interrupts leader output already streaming on stdout.
func errLineAfterStream(format string, args ...any) {
	fmt.Fprintln(os.Stderr)
	errLine("prompt", format, args...)
}

// markConnected records a successful connection.
func markConnected(s *ui.Status) {
	s.State = ui.StateConnected
	s.Sessions++
	s.Attempt = 0
	s.RetryAt = time.Time{}
}

// retrying records the wait before the next attempt, which the status bar
// counts down.
func retrying(failures int, backoff time.Duration) func(*ui.Status) {
	retryAt := time.Now().Add(backoff)
	return func(s *ui.Status) {
		s.State = ui.StateRetrying
		s.RetryAt = retryAt
		s.Attempt = failures
	}
}

// linkDiagCounter tallies pion's own warnings and errors in the status bar.
// They are the ICE/TURN churn that used to scroll past as `turnc ERROR: Fail to
// refresh permissions` walls: worth a count, not worth a line each. The records
// themselves stay available through SLICC_DEBUG=1.
func linkDiagCounter(console *ui.Console) logging.PionEvent {
	return func(_ string, level slog.Level, _ string) {
		if level >= slog.LevelWarn {
			console.CountDiag()
		}
	}
}

// printSessionSummary tears the status bar down and, for a session that reached
// the leader at least once, replaces it with one closing line — the numbers the
// bar was showing, kept in the scrollback.
func printSessionSummary(console *ui.Console) {
	console.Stop()
	st := console.Snapshot()
	if st.Sessions == 0 {
		return
	}
	console.Line(ui.KindInfo, "session ended after %s — %s, %s, %s",
		ui.CompactDuration(time.Since(st.Started)),
		plural(st.Execs, "exec"),
		plural(st.Sessions-1, "reconnect"),
		plural(st.Diags, "link diagnostic"))
}

// followPeer is the status bar's "who and how" field: the identity a leader
// command would run as, plus the runner it goes through.
//
// The host is shortened to its first label — the bar competes for one line, and
// "laptop" says the same thing there as "laptop.local". The banner and the MOTD
// keep the full name; those are the identity record.
func followPeer(mode ui.Mode, runner []string) string {
	who := fmt.Sprintf("%s@%s", currentUser(), shortHost(hostname()))
	if len(runner) == 0 {
		return who + " (no exec)"
	}
	return fmt.Sprintf("%s %s %s", who, mode.Glyph(ui.GlyphSeparator), strings.Join(runner, " "))
}

func shortHost(host string) string {
	if i := strings.IndexByte(host, '.'); i > 0 {
		return host[:i]
	}
	return host
}

func plural(n int, noun string) string {
	if n == 1 {
		return fmt.Sprintf("%d %s", n, noun)
	}
	return fmt.Sprintf("%d %ss", n, noun)
}

// --- helpers -----------------------------------------------------------------

// followArt is the small ASCII wordmark printed at `follow` startup (suppress
// with --no-banner). It greets the human at the terminal; the machine-facing
// summary the connecting agent sees travels over the wire as followMotd.
const followArt = `   _____ _ _
  / ____| (_)
 | (___ | |_  ___ ___
  \___ \| | |/ __/ __|
  ____) | | | (_| (__
 |_____/|_|_|\___\___|   follow
`

// printFollowBanner writes the startup banner: the ASCII wordmark (unless
// suppressed), who the leader would run as, the runner, and — when the runner
// looks like it won't actually execute commands — a heuristic warning.
//
// The banner is written with Console.Raw, so its wording and layout are
// byte-identical whether or not a terminal is attached: only the color changes.
// A safety warning is not a place to vary text by output stream.
func printFollowBanner(console *ui.Console, fa followArgs) {
	if fa.showBanner {
		console.Raw(ui.StyleBoldCyan, followArt)
	}
	who := fmt.Sprintf("%s@%s", currentUser(), hostname())
	if len(fa.runner) == 0 {
		console.Line(ui.KindInfo, "connecting as %s (exec disabled — no runner given)", who)
		return
	}
	console.Raw(ui.StyleBoldRed, fmt.Sprintf("⚠  the leader can run commands on this machine as %s", who))
	if fa.eval {
		console.Raw(ui.StyleDim, fmt.Sprintf(
			"   REPL/eval mode: one persistent `%s` process; each command is a line on its stdin",
			strings.Join(fa.runner, " ")))
		console.Raw(ui.StyleDim, "   (a response ends once the REPL goes quiet; state persists across commands)")
		if warn := evalRunnerWarning(fa.runner); warn != "" {
			console.Raw(ui.StyleYellow, "⚠  "+warn)
		}
		return
	}
	console.Raw(ui.StyleDim, fmt.Sprintf(
		"   via: %s <command>   (each command is printed here as it runs)", strings.Join(fa.runner, " ")))
	if warn := runnerExecWarning(fa.runner); warn != "" {
		console.Raw(ui.StyleYellow, "⚠  "+warn)
	}
}

// evalRunnerWarning flags REPLs that are known to buffer piped stdin instead
// of evaluating per line — the eval-mode counterpart of the `follow bash`
// footgun. node reads the WHOLE pipe before running unless forced interactive.
func evalRunnerWarning(runner []string) string {
	base := shellBase(runner[0])
	if base != "node" {
		return ""
	}
	for _, tok := range runner[1:] {
		if tok == "-i" || tok == "--interactive" {
			return ""
		}
	}
	return "node buffers piped stdin until EOF — you probably want: follow --eval node -i"
}

// followMotd is the concise, one-line description the follower advertises in its
// hello handshake. The leader surfaces it to the agent (via `ssh --list`) so the
// first `ssh` reveals what the target is, who it runs as, and its platform.
// Empty for a no-runner follower (nothing is exec-capable to describe).
func followMotd(runner []string, eval bool) string {
	if len(runner) == 0 {
		return ""
	}
	if eval {
		return fmt.Sprintf("slicc-cli REPL target · %s@%s · %s/%s · persistent `%s` session: send %s code, not shell commands; state persists across commands",
			currentUser(), hostname(), runtime.GOOS, runtime.GOARCH, strings.Join(runner, " "), shellBase(runner[0]))
	}
	return fmt.Sprintf("slicc-cli exec target · %s@%s · %s/%s · runner: %s · runs as this user (RCE by design)",
		currentUser(), hostname(), runtime.GOOS, runtime.GOARCH, strings.Join(runner, " "))
}

// knownShells are interactive/POSIX shells that need a `-c` argument to run a
// command LINE; without it they treat the argument as a script FILE path.
var knownShells = map[string]bool{
	"bash": true, "sh": true, "zsh": true, "dash": true,
	"ksh": true, "ash": true, "fish": true, "elvish": true,
}

// wrapperTools launch another program; the leader's command becomes argv to
// them, so unless they end in a shell `-c` the command isn't a shell line.
var wrapperTools = map[string]bool{
	"docker": true, "podman": true, "nerdctl": true, "container": true,
	"kubectl": true, "lxc": true, "lxc-attach": true, "flatpak-spawn": true, "ssh": true,
}

// runnerExecWarning returns a non-empty warning when the runner very likely
// won't run the leader's command as a shell command line — the classic
// `follow bash` footgun (bare `bash <arg>` execs <arg> as a script file, so
// `ls` → "cannot execute binary file", `echo hi` → "No such file or directory").
func runnerExecWarning(runner []string) string {
	if len(runner) == 0 {
		return ""
	}
	joined := strings.Join(runner, " ")
	// A shell must be followed by -c to run a command line, not a script file.
	// Use the LAST shell token so `docker exec … sh -c` is judged on its `sh`.
	lastShell := -1
	for i, tok := range runner {
		if knownShells[shellBase(tok)] {
			lastShell = i
		}
	}
	if lastShell >= 0 {
		for _, tok := range runner[lastShell+1:] {
			if tok == "-c" {
				return "" // e.g. `bash -c`, `docker exec -i box sh -c`
			}
		}
		base := shellBase(runner[lastShell])
		return fmt.Sprintf(
			"runner %q has no -c: %s treats the leader's command as a script FILE, not a command line — you probably want: %s -c",
			joined, base, base)
	}
	if wrapperTools[shellBase(runner[0])] {
		return fmt.Sprintf(
			"runner %q ends without a shell -c: the leader's command is passed as arguments to %s, not a shell line — end it with e.g. `sh -c` if you want shell command lines",
			joined, shellBase(runner[0]))
	}
	return ""
}

// shellBase reduces a runner token to its command name (drops any directory and
// a trailing .exe) so `/bin/bash` and `bash.exe` both match `bash`.
func shellBase(tok string) string {
	b := tok
	if i := strings.LastIndexAny(b, `/\`); i >= 0 {
		b = b[i+1:]
	}
	return strings.TrimSuffix(b, ".exe")
}

func currentUser() string {
	for _, k := range []string{"USER", "USERNAME", "LOGNAME"} {
		if v := os.Getenv(k); v != "" {
			return v
		}
	}
	return "unknown"
}

func hostname() string {
	if h, err := os.Hostname(); err == nil && h != "" {
		return h
	}
	return "localhost"
}

// diagLogger is the process-wide diagnostic logger. Diagnostics go to stderr so
// they never interleave with the leader output that `prompt`/`exec`/`watch`
// stream to stdout.
var diagLogger = logging.NewFromEnv(os.Stderr)

// debugLogf is the `func(format string, args ...any)` seam consumed by
// tray.Options.Logf; it forwards into the structured logger.
func debugLogf(format string, args ...any) {
	diagLogger.Logf(format, args...)
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

func minDuration(a, b time.Duration) time.Duration {
	if a < b {
		return a
	}
	return b
}

func newID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	b[6] = (b[6] & 0x0f) | 0x40
	b[8] = (b[8] & 0x3f) | 0x80
	return fmt.Sprintf("%x-%x-%x-%x-%x", b[0:4], b[4:6], b[6:8], b[8:10], b[10:16])
}
