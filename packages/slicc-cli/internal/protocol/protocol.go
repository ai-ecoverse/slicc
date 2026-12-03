// Package protocol mirrors the tray sync data-channel wire contract from
// packages/shared-ts/src/tray-sync-protocol.ts. The CLI is a follower, so it
// only models the message variants it produces or consumes; everything else is
// ignored (decoded as an unknown type). Field names and JSON tags must match
// the TypeScript union exactly — the golden corpus test guards this.
package protocol

import "encoding/json"

// TraySyncProtocolVersion mirrors TRAY_SYNC_PROTOCOL_VERSION.
//
// v6 added `tab.teleport.request` (a follower asking the leader to open a tray
// tab locally, carrying its cookies + web storage). The CLI is exec-only — it
// hosts no browser targets and never originates or handles it — so the bump is
// version bookkeeping, not new surface here. Leaving `capabilities.browser`
// unset (this struct has no such field) is what keeps a v6 leader from ever
// selecting this follower as a teleport destination: its `tab.open` would hang
// rather than fail, so the leader now requires the flag instead of optimistically
// assuming an un-advertised follower can serve one.
//
// v8 says this peer derives a unit's role from `ScoopSummary.parentId` alone
// (#2358). Stage 3 deleted the deprecated `isCone` flag from the wire;
// announcing 8 is how a peer said it no longer needed that flag. Safe to
// announce unconditionally here: the CLI is exec-only and decodes no
// `ScoopSummary` at all — bookkeeping, not new surface.
//
// v9 is a LEADER capability (`request_snapshot.peek`, a snapshot that does not
// move the peer's selection). The CLI never requests a snapshot of a unit it is
// not using, so this is bookkeeping a third time.
//
// v10 is a LEADER capability too: it acks every delivered `user_message` with
// `user_message_ack`, sent to the sender alone, once it handed the prompt to
// its kernel (`accepted`) or could not (`rejected`). `accepted` is not "the
// agent started". `prompt` exits non-zero on a `rejected` ack instead of
// waiting for a turn that will never start; an older leader sends none, and
// `prompt` behaves exactly as before.
const TraySyncProtocolVersion = 10

// RuntimeTag is the runtime the CLI attaches with (mirrors 'slicc-standalone').
const RuntimeTag = "slicc-cli"

// Capabilities is the additive `hello.capabilities` advertisement.
type Capabilities struct {
	// Exec marks this peer as able to run OS shell commands (the `follow` CLI).
	//
	// No `omitempty`: a peer that sends `capabilities` at all is making a
	// statement, and `omitempty` would erase an explicit `exec: false` into an
	// absent field. The leader's gate reads `peerCapabilities?.exec`, so the
	// two behave alike today — but only one of them survives a round-trip, and
	// the iOS follower does send an explicit false.
	Exec bool `json:"exec"`
	// Browser / OAuthPopup / SudoApproval / Biometric are additive flags the
	// browser and iOS followers advertise (v7 added the sudo pair, #2062).
	// The CLI never sets them; they are modeled so a corpus round-trip keeps
	// every field a real peer sends.
	Browser      *bool `json:"browser,omitempty"`
	OAuthPopup   *bool `json:"oauthPopup,omitempty"`
	SudoApproval *bool `json:"sudoApproval,omitempty"`
	Biometric    *bool `json:"biometric,omitempty"`
	// Computer is the macOS native-capture advertisement (`computer.native.*`).
	// The CLI never sets it; modeled so a corpus round-trip keeps the field.
	Computer *bool `json:"computer,omitempty"`
}

// Hello is the additive version handshake both sides send first.
type Hello struct {
	Type            string        `json:"type"` // "hello"
	ProtocolVersion int           `json:"protocolVersion"`
	Runtime         string        `json:"runtime,omitempty"`
	Capabilities    *Capabilities `json:"capabilities,omitempty"`
	// Motd is an optional one-line description the leader surfaces to the agent
	// (e.g. `ssh --list`) — who/what the exec target is. Additive + optional.
	Motd string `json:"motd,omitempty"`
	// PairID marks this peer and the headless Sliccstart `follow --computer`
	// spawned as the SAME machine, so the leader lists one roster entry holding
	// both `exec` and `computer` instead of the Mac twice (#3260).
	//
	// Minted per CLI process (`internal/computer.NewPairID`) rather than taken
	// from the runtime id: the bootstrap id does not exist until the first
	// attach and changes on every reconnect, while the launcher is spawned
	// before either happens.
	PairID string `json:"pairId,omitempty"`
}

// ExecRequest asks the receiving peer to run a shell command.
type ExecRequest struct {
	Type      string            `json:"type"` // "exec.request"
	RequestID string            `json:"requestId"`
	Command   string            `json:"command"`
	Cwd       string            `json:"cwd,omitempty"`
	Env       map[string]string `json:"env,omitempty"`
	// Stdin is optional base64-encoded stdin bytes (mirrors exec.chunk data).
	Stdin string `json:"stdin,omitempty"`
}

// ExecChunk is one streamed stdout/stderr block; Data is base64-encoded bytes.
type ExecChunk struct {
	Type      string `json:"type"` // "exec.chunk"
	RequestID string `json:"requestId"`
	Stream    string `json:"stream"` // "stdout" | "stderr"
	Data      string `json:"data"`   // base64
}

// ExecResponse is the terminal reply for an ExecRequest.
type ExecResponse struct {
	Type      string `json:"type"` // "exec.response"
	RequestID string `json:"requestId"`
	ExitCode  int    `json:"exitCode"`
	Signal    string `json:"signal,omitempty"`
	Error     string `json:"error,omitempty"`
}

// ExecSignal cancels a running ExecRequest.
type ExecSignal struct {
	Type      string `json:"type"` // "exec.signal"
	RequestID string `json:"requestId"`
	Signal    string `json:"signal"` // "SIGINT" | "SIGTERM" | "SIGKILL"
}

// UserMessage is a chat turn sent to the leader (the `prompt` subcommand).
type UserMessage struct {
	Type      string `json:"type"` // "user_message"
	Text      string `json:"text"`
	MessageID string `json:"messageId"`
}

// Abort cancels the leader's in-flight turn.
type Abort struct {
	Type string `json:"type"` // "abort"
}

// AbortAck is the leader confirming that the aborted unit, and every scoop it
// owned, is no longer processing. `prompt` does not exit on the interrupt
// until this arrives.
type AbortAck struct {
	Type     string   `json:"type"` // "abort_ack"
	ScoopJid string   `json:"scoopJid"`
	Stopped  []string `json:"stopped"`
}

// Ping is a liveness probe.
type Ping struct {
	Type string `json:"type"` // "ping"
}

// Pong is a liveness reply.
type Pong struct {
	Type string `json:"type"` // "pong"
}

// Status is a scoop processing-state update (leader→follower). On a live browser
// float the leader emits no `turn_end` agent event; a turn's completion shows up
// as scoopStatus going "processing" → "ready", which is how `prompt` ends.
type Status struct {
	Type        string `json:"type"` // "status"
	ScoopStatus string `json:"scoopStatus"`
	ScoopJid    string `json:"scoopJid,omitempty"`
}

// AgentEventEnvelope wraps a streamed agent event (leader→follower).
type AgentEventEnvelope struct {
	Type     string     `json:"type"` // "agent_event"
	Event    AgentEvent `json:"event"`
	ScoopJid string     `json:"scoopJid"`
}

// AgentEvent mirrors the subset of AgentEvent (agent-wire-types.ts) the CLI
// renders while streaming a turn. Unknown event `type`s are simply not printed.
type AgentEvent struct {
	Type      string          `json:"type"`
	MessageID string          `json:"messageId,omitempty"`
	Text      string          `json:"text,omitempty"`
	ToolName  string          `json:"toolName,omitempty"`
	ToolInput json.RawMessage `json:"toolInput,omitempty"`
	Result    string          `json:"result,omitempty"`
	IsError   *bool           `json:"isError,omitempty"`
	Error     string          `json:"error,omitempty"`
}

// UserMessageEcho is the leader's echo of a user message to followers (the
// human's prompt); `watch` renders it so the CLI shows the same thread the
// browser does.
type UserMessageEcho struct {
	Type      string `json:"type"` // "user_message_echo"
	Text      string `json:"text"`
	MessageID string `json:"messageId,omitempty"`
	ScoopJid  string `json:"scoopJid,omitempty"`
}

// UserMessageAck settles one of this follower's own `user_message`s
// (leader→follower, v10): the leader handed the prompt to its kernel
// ("accepted") or could not ("rejected", with a human-readable Error).
// "accepted" does not mean the agent started. Sent only to the sender, keyed
// by the follower's MessageID. Code is an additive typed reason on a
// rejection (AckCodeSevenRequired); an unknown or absent Code falls back to
// Error.
type UserMessageAck struct {
	Type      string `json:"type"` // "user_message_ack"
	MessageID string `json:"messageId"`
	ScoopJid  string `json:"scoopJid"`
	State     string `json:"state"` // "accepted" | "rejected"
	Error     string `json:"error,omitempty"`
	Code      string `json:"code,omitempty"`
}

// NewSession asks the leader to start a fresh conversation on the cone this
// follower is viewing (follower→leader), like the browser's "New chat". Action
// is "save" (freeze the old chat and extract memories), "skip" (freeze it, no
// memories) or "erase" (discard it: no freezer, no memories).
type NewSession struct {
	Type   string `json:"type"` // "new_session"
	Action string `json:"action"`
}

// RequestSnapshot asks for a unit's transcript (follower→leader). Peek reads it
// without moving the leader's record of what this follower is viewing.
type RequestSnapshot struct {
	Type     string `json:"type"` // "request_snapshot"
	ScoopJid string `json:"scoopJid,omitempty"`
	Peek     bool   `json:"peek,omitempty"`
}

// Snapshot is a unit's transcript (leader→follower). Messages stay raw: the CLI
// reads only each message's role, and raw keeps every field a leader sends.
type Snapshot struct {
	Type     string            `json:"type"` // "snapshot"
	Messages []json.RawMessage `json:"messages"`
	ScoopJid string            `json:"scoopJid"`
}

// ModelsRequest asks for the leader's model catalogue (follower→leader).
type ModelsRequest struct {
	Type string `json:"type"` // "models.request"
}

// ModelCatalogEntry is one model a follower may pick (TrayModelCatalogEntry).
// ModelID is provider-qualified ("provider:model"), the exact id model.select takes.
type ModelCatalogEntry struct {
	ProviderName string `json:"providerName"`
	ModelID      string `json:"modelId"`
	ModelName    string `json:"modelName"`
	Reasoning    bool   `json:"reasoning"`
}

// ModelsList is the leader's model catalogue (leader→follower). Models is what
// a person may pick; HiddenModels are selectable models the human pickers hide
// (e.g. Haiku), sent apart so an older follower that ignores the field shows
// exactly the list it always did. model.select accepts ids from either list.
type ModelsList struct {
	Type         string              `json:"type"` // "models.list"
	Models       []ModelCatalogEntry `json:"models"`
	HiddenModels []ModelCatalogEntry `json:"hiddenModels,omitempty"`
}

// ModelSelect picks the model of a cone (follower→leader). The leader applies
// only an exact catalogue ModelID and answers with a model.state broadcast.
type ModelSelect struct {
	Type     string `json:"type"` // "model.select"
	ModelID  string `json:"modelId"`
	ScoopJid string `json:"scoopJid,omitempty"`
}

// ThinkingSet asks the leader to change one unit's thinking level
// (follower→leader). The leader answers with a model.state broadcast.
// EffortOverride carries a raw effort above the thinking-level enum (`max`);
// omit it to clear a previous override.
type ThinkingSet struct {
	Type           string `json:"type"` // "thinking.set"
	ScoopJid       string `json:"scoopJid"`
	ThinkingLevel  string `json:"thinkingLevel"`
	EffortOverride string `json:"effortOverride,omitempty"`
}

// ModelSelectionState is TrayModelSelectionState: the model a cone runs now.
type ModelSelectionState struct {
	ActiveModelID  string `json:"activeModelId"`
	ScoopJid       string `json:"scoopJid"`
	ThinkingLevel  string `json:"thinkingLevel,omitempty"`
	EffortOverride string `json:"effortOverride,omitempty"`
	// ResolvedThinkingLevel is the level the next prompt will run, after the
	// model's thinking map, clamping, and the effort lock. Empty on a leader
	// that only echoes the request. `adaptive` means the model cannot disable
	// thinking, so an unset or `off` record still thinks.
	ResolvedThinkingLevel string `json:"resolvedThinkingLevel,omitempty"`
	// ResolvedEffortOverride is the effort the next prompt will send. `max`
	// when that override is actually in force; empty when it was dropped.
	ResolvedEffortOverride string `json:"resolvedEffortOverride,omitempty"`
}

// ModelState reports the model of the cone this follower views (leader→follower).
type ModelState struct {
	Type  string              `json:"type"` // "model.state"
	State ModelSelectionState `json:"state"`
}

// Envelope is used to sniff the discriminant `type` before full decoding.
type Envelope struct {
	Type string `json:"type"`
}

// ChunkFrame is one frame of a message too large for a single SCTP send.
//
// It mirrors TrayChunkFrame in packages/shared-ts/src/tray-sync-protocol.ts and
// deliberately sits BELOW the message discriminants above: a sender splits an
// oversize serialized message into frames, and a receiver reassembles them
// before looking at `type` at all. That is why it needs no entry in the golden
// corpus (which enumerates the message unions) and why Conn.dispatch intercepts
// it ahead of the type switch.
//
// ChunkData slices are concatenated in ChunkIndex order to recover the original
// message bytes.
type ChunkFrame struct {
	Type        string `json:"type"`
	ChunkID     string `json:"chunkId"`
	ChunkIndex  int    `json:"chunkIndex"`
	TotalChunks int    `json:"totalChunks"`
	ChunkData   string `json:"chunkData"`
}

// Message type discriminants used across the CLI.
const (
	TypeHello           = "hello"
	TypePing            = "ping"
	TypePong            = "pong"
	TypeExecRequest     = "exec.request"
	TypeExecChunk       = "exec.chunk"
	TypeExecResponse    = "exec.response"
	TypeExecSignal      = "exec.signal"
	TypeAgentEvent      = "agent_event"
	TypeUserMessageEcho = "user_message_echo"
	TypeUserMessageAck  = "user_message_ack"
	TypeAbortAck        = "abort_ack"
	TypeStatus          = "status"
	TypeNewSession      = "new_session"
	TypeRequestSnapshot = "request_snapshot"
	TypeSnapshot        = "snapshot"
	TypeModelsRequest   = "models.request"
	TypeModelsList      = "models.list"
	TypeModelSelect     = "model.select"
	TypeModelState      = "model.state"
	TypeThinkingSet     = "thinking.set"
	TypeError           = "error"

	// TypeChunk is the transport-level chunk frame (see ChunkFrame). The `__`
	// prefix marks reserved transport vocabulary that can never collide with a
	// semantic message type.
	TypeChunk = "__chunk"

	StreamStdout = "stdout"
	StreamStderr = "stderr"

	ScoopStatusProcessing = "processing"
	ScoopStatusReady      = "ready"
	ScoopStatusError      = "error"

	AckAccepted = "accepted"
	AckRejected = "rejected"

	// AckCodeSevenRequired is a SLICC 6 leader that takes no new prompts
	// until it moves to SLICC 7. Retrying cannot help.
	AckCodeSevenRequired = "seven-required"

	AgentMessageStart = "message_start"
	AgentContentDelta = "content_delta"
	AgentContentDone  = "content_done"
	AgentTurnEnd      = "turn_end"
	AgentError        = "error"
	AgentToolUseStart = "tool_use_start"
	AgentToolResult   = "tool_result"
)
