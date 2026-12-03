/**
 * OffscreenClient — side panel's interface to the offscreen agent engine.
 *
 * Replaces direct Orchestrator usage in extension mode. Sends commands via
 * chrome.runtime messages and receives events back. Provides:
 * - AgentHandle for the chat panel
 * - Orchestrator-compatible facade for scoops/memory/scoop-switcher panels
 * - State sync on reconnect with retry logic
 */

import { createLogger } from '../base/logger.js';
import type { MessageAttachment } from '../core/attachments.js';
import type { CompactionFailureClass, CompactionState } from '../core/context-compaction.js';
import { TurnRefusedError, turnRefusalCodeOf } from '../core/seven-required.js';
import type { LocalVfsClient } from '../kernel/local-vfs-client.js';
import type {
  AgentEventMsg,
  AgentSpawnResultMsg,
  CompactionStateMsg,
  ErrorMsg,
  ExtensionMessage,
  ForwardedLickEvent,
  IncomingMessageMsg,
  LickBackpressureMsg,
  MessageUpdatedMsg,
  OffscreenToPanelMessage,
  PanelToOffscreenMessage,
  ScoopChatMessagesMsg,
  ScoopCreatedMsg,
  ScoopListMsg,
  ScoopMessagesReplacedMsg,
  ScoopSnapshotConfig,
  ScoopStatusMsg,
  ScoopTranscriptMsg,
  SessionBudgetWindow,
  SessionStatsMsg,
  SetScoopModelAckMsg,
  SetThinkingLevelAckMsg,
  SprinkleLickOrigin,
  StateSnapshotMsg,
  SudoApprovalMsg,
  TrayFollowerStatusSnapshot,
  TrayLeaderStatusSnapshot,
  TrayRuntimeStatusMsg,
  UserMessageAckMsg,
} from '../kernel/messages.js';
import { createPanelChromeRuntimeTransport } from '../kernel/transport-chrome-runtime.js';
import type { KernelClientFacade, KernelTransport } from '../kernel/types.js';
import type { AgentSpawnOptions, AgentSpawnResult } from '../scoops/agent-bridge.js';
import { CompactionRowTracker } from '../scoops/compaction-rows.js';
import type { LickEvent, WebhookDeliveryDisposition } from '../scoops/lick-manager.js';
import { setFollowerTrayRuntimeStatus } from '../scoops/tray-follower-status.js';
import { setLeaderTrayRuntimeStatus } from '../scoops/tray-leader.js';
import type {
  RegisteredScoop,
  ScoopTabState,
  ThinkingLevel,
  WorkUnitModel,
} from '../scoops/types.js';
import type { TerminalEventMsg } from '../shell/terminal-protocol.js';
import { isRootUnit, rootsOf } from '../work-unit/policy.js';
import {
  modelFor,
  normalizeScoopRecord,
  setUnitThinking,
  thinkingFor,
} from '../work-unit/record.js';
import { getComputersStore } from './computers-store.js';

/**
 * How long a webhook delivery waits for the worker's disposition before the
 * caller falls back to the legacy receipt (#2524). Deliberately short: the tray
 * worker is holding a public HTTP request open behind it, and every branch of
 * `handleWebhookEvent` is synchronous once the worker has the message.
 */
const WEBHOOK_DELIVERY_ACK_TIMEOUT_MS = 2000;

/**
 * Bound for the panel-RPC that waits on a kernel `user-message-ack`. Matches
 * the model/thinking RPCs: KernelTransport.send is fire-and-forget and a
 * locked {@link OffscreenClient.send} drops traffic, so an unbounded wait
 * would hang `deliverFollowerMessage` forever if the ack never arrives (#3516).
 * The kernel acks on handoff (not after the full agent turn), so idle turns
 * do not race this bound.
 */
const USER_MESSAGE_ACK_TIMEOUT_MS = 5000;

import type { AgentHandle, ChatMessage, AgentEvent as UIAgentEvent } from './types.js';

const log = createLogger('offscreen-client');

// Compile-time guard: the real `LickEvent`'s carrier fields must stay
// assignable to the wire mirror `ForwardedLickEvent` (messages.ts can't import
// LickEvent directly). `ForwardedLickEvent` is intentionally a loose carrier
// (`[key: string]: unknown`) that an `interface` source can't satisfy
// wholesale, so we assert the named carrier fields with NO cast — if
// `type` / `timestamp` / `body` drift, this fails the build instead of
// silently breaking the `as unknown as LickEvent` casts at the boundary.
const _assertLickWireCarrier: (
  e: LickEvent
) => Pick<ForwardedLickEvent, 'type' | 'timestamp' | 'body'> = (e) => e;
void _assertLickWireCarrier;

/** Stats bundle the worker computes on demand: cost + per-scoop context fill. */
export interface SessionStats {
  /** Total session cost (USD) across all scoops, dropped ones included. */
  totalCost: number;
  /** Blended 15-minute, 60-minute, and full-session spend rate in USD/hour. */
  burnRate: number;
  /** Per-scoop context-window fill, 0..1 (last assistant turn's usage). */
  fills: Array<{ jid: string; fill: number }>;
  /** Per-model cost breakdown, sorted by cost descending. */
  models: Array<{ model: string; cost: number; turns: number; tokens: number }>;
  /** Per-scoop cost breakdown, including its active/historical source. */
  scoops: Array<{
    name: string;
    model: string;
    cost: number;
    type: 'cone' | 'scoop';
    source: 'live' | 'dropped' | 'frozen';
  }>;
  /** The provider's rolling budget window, when it bills against one. */
  budget?: SessionBudgetWindow;
}

/**
 * What the panel learns about a compaction phase beyond its name: the
 * trigger (so an idle round is worded as one) and, once written, where the
 * pre-compaction transcript went.
 */
export interface CompactionNoticeDetail {
  trigger: 'threshold' | 'overflow' | 'idle';
  transcriptPath?: string;
  /** Safe provider-failure category; never raw provider text. */
  failure?: CompactionFailureClass;
  /** Set only by a round whose adoption is decided after it returns. */
  roundId?: string;
}

export interface OffscreenClientCallbacks {
  onStatusChange: (scoopJid: string, status: ScoopTabState['status']) => void;
  onScoopCreated: (scoop: RegisteredScoop) => void;
  onScoopListUpdate: (scoops: ScoopListMsg['scoops']) => void;
  onIncomingMessage: (scoopJid: string, message: IncomingMessageMsg['message']) => void;
  /** Sustained lick deferral; `count: 0` retracts the selected scoop's notice. */
  onLickBackpressure?: (
    scoopJid: string,
    info: Pick<LickBackpressureMsg, 'count' | 'waitingMs'>
  ) => void;
  /**
   * In-place state update for an already-delivered message (currently a
   * settled actionable lick): the panel flips the rendered card located by
   * `lickId` instead of appending a row. Parity path for standalone +
   * extension — both floats route through this client.
   */
  onMessageUpdate?: (
    scoopJid: string,
    update: { messageId: string; lickId?: string; lickState?: ChatMessage['lickState'] }
  ) => void;
  /**
   * Whole-history replacement (used when the offscreen acts as a tray
   * follower and receives a snapshot from the leader). The payload has
   * already been persisted to IndexedDB by the offscreen, so callers
   * just need to repaint the chat for the matching scoop.
   */
  onScoopMessagesReplaced?: (
    scoopJid: string,
    messages: ScoopMessagesReplacedMsg['messages'],
    /**
     * Authoritative pending-queue ids for this scoop, in delivery order, or
     * `undefined` when the sender could not answer (#2354). See
     * {@link ScoopMessagesReplacedMsg.queuedIds}.
     */
    queuedIds?: string[]
  ) => void;
  /** Called when the offscreen engine is ready and state has been received. */
  onReady?: () => void;
  /**
   * Fired when a scoop's compaction transformer enters or leaves a
   * phase. The panel uses this to render a ghost-bubble affordance
   * while the agent is silent on summarize / memory-extract calls;
   * `'idle'` clears the affordance.
   */
  onCompactionStateChange?: (
    scoopJid: string,
    state: 'summarizing' | 'extracting-memory' | 'fallback' | 'cancelled' | 'idle',
    detail: CompactionNoticeDetail
  ) => void;
  /**
   * Fired when any scoop (selected or not) produces meaningful agent
   * activity — text deltas, tool starts, tool UI, or turn ends. Lets
   * the host move the navbar `attention` (googly eyes) to whichever
   * scoop is actively streaming, regardless of selection. Does NOT
   * affect which scoop's thread renders — the selection gate that
   * controls thread routing in {@link handleAgentEvent} is unchanged.
   */
  onScoopActivity?: (scoopJid: string) => void;
  /**
   * Fired when any scoop (selected or not) crosses between waiting on the
   * model and running a tool, so the switcher tab can shape its centre pin
   * the way the composer's send button shapes its busy treatment. Deduped —
   * only an actual change fires. This is the per-scoop twin of
   * `WcChatController`'s busy phase, which only tracks the focused thread.
   */
  onScoopPhaseChange?: (scoopJid: string, phase: ScoopBusyPhase) => void;
}

/** What a busy scoop is busy with. Mirrors `<slicc-send-button>`'s `phase`. */
export type ScoopBusyPhase = 'thinking' | 'tool';

export class OffscreenClient implements KernelClientFacade {
  private eventListeners = new Set<(event: UIAgentEvent) => void>();
  /**
   * Transcript events of units this page is NOT displaying. The thread on this
   * screen has no use for them, but a tray follower reading one of those units
   * does: without them its transcript froze the moment this leader looked at
   * another cone, and a prompt it sent never showed a reply.
   */
  private backgroundEventListeners = new Set<(scoopJid: string, event: UIAgentEvent) => void>();
  /** The open assistant message per BACKGROUND unit — the mirror of `currentMessageId`. */
  private backgroundMessageId = new Map<string, string>();
  private callbacks: OffscreenClientCallbacks;
  private scoops: RegisteredScoop[] = [];
  private scoopStatuses = new Map<string, ScoopTabState['status']>();
  private currentMessageId = new Map<string, string>();
  /**
   * Per-scoop compaction-row bookkeeping — one row per round, settled or
   * retracted in place (`scoops/compaction-rows.ts`). Deliberately separate
   * from `currentMessageId`: a compaction row must never become the target a
   * real assistant stream appends to (#2843).
   *
   * The kernel drives an identical tracker to PERSIST the same row, so the
   * verdict this panel renders and the one a reload restores come from one
   * reducer rather than two readings of the phase stream. The kernel's id
   * wins (`CompactionStateMsg.rowId`); this tracker only mints one for a
   * kernel too old to send it.
   */
  private readonly compactionRows = new CompactionRowTracker(
    (scoopJid) => `compaction-${scoopJid}-${uid()}`
  );
  /**
   * Tool calls in flight per scoop — incremented on `tool_start`, decremented
   * on the matching `tool_end`. A scoop is in the `tool` phase while this is
   * above zero and `thinking` otherwise. Kept here rather than in the host
   * because the raw per-scoop tool events never leave this class: everything
   * downstream of the selection gate is the SELECTED scoop's thread only.
   */
  private toolDepth = new Map<string, number>();
  private ready = false;
  private stateRetryTimer: ReturnType<typeof setInterval> | null = null;
  private localFs: LocalVfsClient | null = null;
  /**
   * Pending `clear-chat` requests awaiting the bridge's ack. Keyed by
   * `requestId`; resolved when a `clear-chat-ack` envelope arrives.
   */
  private pendingClearAcks = new Map<string, () => void>();
  /**
   * Pending webhook deliveries awaiting the worker's disposition (#2524).
   * Keyed by `requestId`; resolved when a `lick-webhook-delivery` envelope
   * arrives, or with `null` when the wait budget expires.
   */
  private pendingWebhookDeliveries = new Map<
    string,
    (disposition: WebhookDeliveryDisposition) => void
  >();
  private pendingAgentSpawnRequests = new Map<
    string,
    { resolve: (result: AgentSpawnResult) => void; reject: (error: Error) => void }
  >();
  /** Pending thinking updates, resolved only after the worker has applied and persisted them. */
  private pendingThinkingAcks = new Map<string, (applied: boolean) => void>();
  /** Level the agent will send, keyed by unit, from the last thinking ack. */
  private streamThinkingByUnit = new Map<
    string,
    { level: ThinkingLevel; effortOverride?: string }
  >();
  private pendingModelAcks = new Map<string, (applied: boolean) => void>();
  /**
   * Pending `user-message` sends awaiting the kernel's verdict (#3505).
   * Keyed by `requestId`; settled when a `user-message-ack` envelope arrives.
   */
  private pendingUserMessageAcks = new Map<
    string,
    { resolve: () => void; reject: (error: Error) => void }
  >();
  /**
   * Pending `request-scoop-transcript` requests awaiting the bridge's
   * reply. Keyed by `requestId`; resolved with the transcript string
   * (or `''` on timeout) when a `scoop-transcript` envelope arrives.
   */
  private pendingTranscriptRequests = new Map<string, (transcript: string) => void>();
  private pendingChatMessagesRequests = new Map<
    string,
    (messages: ScoopMessagesReplacedMsg['messages']) => void
  >();
  private pendingStatsRequests = new Map<string, (stats: SessionStats) => void>();
  private pendingSudoRequests = new Map<
    string,
    (decision: import('../sudo/types.js').SudoDecision) => void
  >();
  /**
   * KernelTransport — defaults to the chrome.runtime adapter.
   * A `MessageChannel`-backed transport can be passed via the
   * constructor so the standalone panel can drive the same client
   * over the kernel worker. The transport delivers raw
   * `ExtensionMessage` envelopes either way so the existing source
   * filter and special-case routing (`sprinkle-op`) stay intact.
   */
  private transport: KernelTransport<ExtensionMessage, PanelToOffscreenMessage>;

  /** Currently selected scoop JID (set by the UI via {@link setSelectedScoopJid}). */
  private _selectedScoopJid: string | null = null;

  get selectedScoopJid(): string | null {
    return this._selectedScoopJid;
  }

  private readonly scoopSelectedListeners = new Set<(jid: string) => void>();

  /**
   * Subscribe to scoop-selection changes. The handler fires whenever
   * the selected scoop JID changes to a non-null value. Returns an
   * unsubscribe function. Used by the extension-leader path so the
   * panel can push the active scoop to offscreen for tray sync.
   */
  onScoopSelected(handler: (jid: string) => void): () => void {
    this.scoopSelectedListeners.add(handler);
    return () => {
      this.scoopSelectedListeners.delete(handler);
    };
  }

  /**
   * Set the currently selected scoop JID and notify listeners. No-op
   * if the value is unchanged. Listeners only fire for non-null
   * selections (a `null` clear is internal bookkeeping).
   */
  setSelectedScoopJid(jid: string | null): void {
    if (this._selectedScoopJid === jid) return;
    this.handOverOpenMessages(this._selectedScoopJid, jid);
    this._selectedScoopJid = jid;
    if (jid === null) return;
    for (const fn of this.scoopSelectedListeners) {
      try {
        fn(jid);
      } catch (err) {
        log.error('onScoopSelected handler threw', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  private locked = false;

  /**
   * Optional transport injection. If omitted (today's extension
   * panel), the chrome.runtime adapter is constructed. Standalone
   * passes a `MessageChannel`-backed transport bound to the kernel
   * worker.
   */
  constructor(
    callbacks: OffscreenClientCallbacks,
    transport?: KernelTransport<ExtensionMessage, PanelToOffscreenMessage>
  ) {
    this.callbacks = callbacks;
    this.transport = transport ?? createPanelChromeRuntimeTransport<PanelToOffscreenMessage>();
    this.setupMessageListener();
    getComputersStore().setSender((msg) => this.send(msg));
  }

  /**
   * Set a local VFS handle for the memory panel / file browser. Typed
   * as `LocalVfsClient` (read-only surface) so accidental panel-side
   * writes fail at compile time. With `slicc_opfs_vfs=opfs`, callers
   * pass a worker-RPC-backed `RemoteVfsClient`; with the flag off, a
   * page-side `VirtualFS` satisfies the same structural type.
   */
  setLocalFS(fs: LocalVfsClient): void {
    this.localFs = fs;
  }

  /**
   * Expose the underlying kernel transport so the page can wire a
   * `RemoteVfsClient` onto the same wire when the `slicc_opfs_vfs`
   * flag routes panel reads through the worker's `VfsRpcHost`. The
   * transport is shared — RemoteVfsClient adds its own `onMessage`
   * subscriber and only acts on `vfs-*-result` envelopes, so existing
   * routing (`agent-event`, `scoop-list`, sprinkle ops, terminal
   * events) keeps flowing untouched.
   */
  getTransport(): KernelTransport<ExtensionMessage, PanelToOffscreenMessage> {
    return this.transport;
  }

  // -------------------------------------------------------------------------
  // AgentHandle (for chat panel)
  // -------------------------------------------------------------------------

  /**
   * Surface a page-side failure on the agent event stream, so a send that
   * never reached the kernel renders exactly like one the kernel refused.
   *
   * Exists because the composer's `AgentHandle` moved onto `WorkUnitClient`
   * (#2382): the protocol has no error variant (no adapter can produce one),
   * so the float that CAN show one is handed the job.
   */
  emitAgentError(error: string): void {
    this.emitToUI({ type: 'error', error });
  }

  createAgentHandle(): AgentHandle {
    return {
      sendMessage: (
        text: string,
        messageId?: string,
        attachments?: MessageAttachment[],
        options?: { steer?: boolean; guestGate?: import('../sudo/types.js').TurnGuestGate }
      ) => {
        if (!this.selectedScoopJid) {
          this.emitToUI({ type: 'error', error: 'No scoop selected' });
          return;
        }
        this.send({
          type: 'user-message',
          scoopJid: this.selectedScoopJid,
          text,
          attachments,
          messageId: messageId ?? `msg-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          ...(options?.steer ? { steer: true as const } : {}),
          ...(options?.guestGate ? { guestGate: options.guestGate } : {}),
        });
      },

      onEvent: (callback: (event: UIAgentEvent) => void) => {
        this.eventListeners.add(callback);
        return () => this.eventListeners.delete(callback);
      },

      stop: () => {
        if (this.selectedScoopJid) {
          this.send({ type: 'abort', scoopJid: this.selectedScoopJid });
        }
      },
    };
  }

  /**
   * Deliver a prompt to a named unit and resolve only after the kernel's
   * verdict (#3505). Unlike {@link createAgentHandle}'s fire-and-forget
   * send, this carries a `requestId` so a refusal from
   * `orchestrator.handleMessage()` rejects instead of silently leaving
   * the leader to ack `accepted` too early.
   *
   * Bounded like the model/thinking RPCs: the transport is fire-and-forget
   * and {@link send} drops traffic when locked, so an unbounded wait would
   * hang `deliverFollowerMessage` forever if the ack never arrives (#3516).
   */
  sendUserMessage(input: {
    scoopJid: string;
    text: string;
    messageId: string;
    attachments?: readonly MessageAttachment[];
    steer?: boolean;
    guestGate?: import('../sudo/types.js').TurnGuestGate;
  }): Promise<void> {
    if (this.locked) {
      return Promise.reject(
        new Error('This window is detached. Close it and use the detached tab.')
      );
    }
    const requestId = `um-${uid()}`;
    const ack = new Promise<void>((resolve, reject) => {
      this.pendingUserMessageAcks.set(requestId, { resolve, reject });
    });
    this.send({
      type: 'user-message',
      requestId,
      scoopJid: input.scoopJid,
      text: input.text,
      messageId: input.messageId,
      ...(input.attachments ? { attachments: [...input.attachments] } : {}),
      ...(input.steer ? { steer: true as const } : {}),
      ...(input.guestGate ? { guestGate: input.guestGate } : {}),
    });
    // Locked mid-send is already rejected above; a restart/detach that drops
    // the envelope still needs this race so the waiter cannot stick forever.
    // Clear the timer on settle so a late timeout reject is not an unhandled
    // rejection after a successful ack.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<void>((_, reject) => {
      timer = setTimeout(
        () => reject(new Error('the kernel did not answer in time')),
        USER_MESSAGE_ACK_TIMEOUT_MS
      );
    });
    return Promise.race([ack, timeout]).finally(() => {
      if (timer !== undefined) clearTimeout(timer);
      this.pendingUserMessageAcks.delete(requestId);
    });
  }

  // -------------------------------------------------------------------------
  // Orchestrator-compatible facade
  // All methods that ScoopsPanel, ScoopSwitcher, and MemoryPanel call.
  // -------------------------------------------------------------------------

  getScoops(): RegisteredScoop[] {
    return this.scoops;
  }

  getScoop(jid: string): RegisteredScoop | undefined {
    return this.scoops.find((s) => s.jid === jid);
  }

  isProcessing(jid: string): boolean {
    return this.scoopStatuses.get(jid) === 'processing';
  }

  /** Bootstrap the cone. Only called once per session when no cone exists on
   *  disk. Non-cone scoops are created inside the offscreen orchestrator by
   *  the agent's `scoop_scoop` tool — never through this path. Adds
   *  optimistically so the UI updates immediately, then sends to offscreen.
   *  The real scoop (with a different JID) replaces the optimistic one when
   *  `scoop-created` arrives. */
  async registerScoop(
    scoop: RegisteredScoop,
    options: { description?: string; prompt?: string } = {}
  ): Promise<void> {
    if (!isRootUnit(scoop)) {
      throw new Error(
        'OffscreenClient.registerScoop is cone-only; use scoop_scoop for non-cone scoops'
      );
    }
    if (!this.scoops.find((s) => s.name === scoop.name)) {
      this.scoops.push(scoop);
      this.scoopStatuses.set(scoop.jid, 'initializing');
    }
    this.send({
      type: 'cone-create',
      name: scoop.name,
      ...(options.description ? { description: options.description } : {}),
      ...(options.prompt ? { prompt: options.prompt } : {}),
      // The selected cone's model rides along so the new cone starts on it
      // (#2310); the kernel falls back to the default root's when absent.
      ...(scoop.model ? { model: scoop.model } : {}),
    });
  }

  /**
   * Drop a scoop or an extra cone. The last cone can never be dropped — the
   * panel would be left with no agent to talk to — so that is rejected here
   * before any optimistic removal (the kernel refuses it independently).
   */
  async unregisterScoop(jid: string): Promise<void> {
    const target = this.scoops.find((s) => s.jid === jid);
    if (target && isRootUnit(target) && rootsOf(this.scoops).length <= 1) {
      throw new Error('Cannot remove the last cone');
    }
    this.send({ type: 'scoop-drop', scoopJid: jid });
    // Optimistically remove
    this.scoops = this.scoops.filter((s) => s.jid !== jid);
    this.scoopStatuses.delete(jid);
  }

  /** No-op in offscreen mode — tab creation happens in offscreen. */
  createScoopTab(_jid: string): void {
    // Offscreen manages scoop tabs internally
  }

  /** Read global memory from the shared VFS (same IndexedDB). */
  async getGlobalMemory(): Promise<string> {
    if (!this.localFs) return '';
    try {
      const content = await this.localFs.readFile('/shared/CLAUDE.md', { encoding: 'utf-8' });
      return typeof content === 'string' ? content : new TextDecoder().decode(content);
    } catch {
      return '';
    }
  }

  /** Return a lightweight context facade for the memory panel.
   *  The memory panel only calls context.getFS() to read CLAUDE.md files. */
  getScoopContext(_jid: string): { getFS: () => LocalVfsClient | null } | undefined {
    if (!this.localFs) return undefined;
    // Return a facade that gives the memory panel access to the shared VFS.
    // The memory panel reads scoop memory at /scoops/{folder}/CLAUDE.md or /workspace/CLAUDE.md.
    return { getFS: () => this.localFs };
  }

  /** Return the shared VFS handle (read-only surface). */
  getSharedFS(): LocalVfsClient | null {
    return this.localFs;
  }

  stopScoop(jid: string): void {
    this.send({ type: 'abort', scoopJid: jid });
  }

  async clearQueuedMessages(_jid: string): Promise<void> {
    // Handled by the abort message
  }

  async deleteQueuedMessage(jid: string, messageId: string): Promise<void> {
    this.send({ type: 'delete-queued-message', scoopJid: jid, messageId });
  }

  /**
   * Tell the kernel to RE-RESOLVE every unit's own recorded model — the
   * provider catalogue changed (account added, re-login, settings closed).
   * This is not a model pick: use {@link setScoopModel} for that (#2310).
   */
  updateModel(): void {
    this.send({ type: 'refresh-model' });
  }

  /**
   * Rebuild every ready/processing unit's system prompt from on-disk skills
   * and memories. Used after upskill install and after New chat's background
   * memory curator / enrichment settles — `clearSession` reloads too early
   * when those passes finish after the chat is cleared.
   */
  reloadSkills(): void {
    this.send({ type: 'reload-skills' });
  }

  /**
   * Set ONE unit's model (#2310) — the selected cone. Persisted on that
   * unit's record by the kernel, mirrored onto the panel's copy when the ack
   * lands, and applied to no other unit: scoops keep the model they were
   * created with and other cones keep theirs.
   *
   * Resolves `false` when the kernel does not know the jid (or the ack is
   * lost); the caller treats that as "not applied" rather than retrying.
   */
  setScoopModel(jid: string, model: WorkUnitModel | undefined): Promise<boolean> {
    const requestId = `model-${uid()}`;
    const ack = new Promise<boolean>((resolve) => {
      this.pendingModelAcks.set(requestId, resolve);
    });
    this.send({ type: 'set-scoop-model', requestId, scoopJid: jid, model });
    return Promise.race([
      ack,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]).finally(() => this.pendingModelAcks.delete(requestId));
  }

  /**
   * Mark this client as locked. While locked, all outbound traffic
   * via send() is dropped and an error is surfaced to the UI.
   * Used by the detached-popout flow to prevent a soon-to-close
   * panel from sending duplicate user actions.
   */
  setLocked(locked: boolean): void {
    this.locked = locked;
  }

  /**
   * Update a scoop's reasoning / thinking level on the offscreen
   * orchestrator. Mirrors the standalone-mode
   * `Orchestrator.setScoopThinkingLevel` call:
   *
   * - The offscreen side mutates the live `Agent.state.thinkingLevel`
   *   so the next agent turn picks up the new value.
   * - It also persists `scoop.config.thinkingLevel` into the
   *   orchestrator's IndexedDB record.
   * - The persisted value is surfaced back to the panel through the
   *   `scoop-list` / `state-snapshot` / `scoop-created` messages
   *   (see `ScoopSnapshotConfig`), so the brain icon rehydrates with
   *   the correct level on reconnect / scoop switch.
   */
  setScoopThinkingLevel(
    jid: string,
    level: ThinkingLevel | undefined,
    effortOverride?: string
  ): Promise<boolean> {
    const requestId = `thinking-${uid()}`;
    const ack = new Promise<boolean>((resolve) => {
      this.pendingThinkingAcks.set(requestId, resolve);
    });
    this.send({ type: 'set-thinking-level', requestId, scoopJid: jid, level, effortOverride });
    return Promise.race([
      ack,
      new Promise<false>((resolve) => setTimeout(() => resolve(false), 5000)),
    ]).finally(() => this.pendingThinkingAcks.delete(requestId));
  }

  /**
   * Cone-only chat clear. Sends a `clear-chat` envelope to the bridge
   * and resolves only after the bridge's `clear-chat-ack` lands — so
   * callers can `await` this before `location.reload()` without
   * racing the offscreen document (which survives the panel reload in
   * extension mode). A 5-second timeout backs out cleanly in the rare
   * case the bridge is wedged; reload still proceeds.
   *
   * `scoopJid` names the root to clear (#2272) — the panel passes the
   * selected cone. Omitted, the bridge clears the default root.
   */
  async clearAllMessages(
    scoopJid?: string,
    options: { discardLiveSnapshot?: boolean } = {}
  ): Promise<void> {
    const requestId = `clear-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ack = new Promise<void>((resolve) => {
      this.pendingClearAcks.set(requestId, resolve);
    });
    this.send({
      type: 'clear-chat',
      requestId,
      ...(scoopJid ? { scoopJid } : {}),
      ...(options.discardLiveSnapshot ? { discardLiveSnapshot: true } : {}),
    });
    await Promise.race([ack, new Promise<void>((resolve) => setTimeout(resolve, 5000))]);
    this.pendingClearAcks.delete(requestId);
  }

  /** Spawn an isolated agent in the kernel realm through the typed transport. */
  spawnAgent(options: AgentSpawnOptions): Promise<AgentSpawnResult> {
    const requestId = `agent-${uid()}`;
    const result = new Promise<AgentSpawnResult>((resolve, reject) => {
      this.pendingAgentSpawnRequests.set(requestId, { resolve, reject });
    });
    // An `AbortSignal` cannot cross the panel↔worker transport, so strip it
    // and translate cancellation into a wire-safe `agent-spawn-abort` keyed
    // by requestId; the kernel reconstructs its own controller (#1972).
    const { signal, ...wireOptions } = options;
    this.send({ type: 'agent-spawn-request', requestId, options: wireOptions });
    if (signal) {
      if (signal.aborted) this.send({ type: 'agent-spawn-abort', requestId });
      else
        signal.addEventListener(
          'abort',
          () => this.send({ type: 'agent-spawn-abort', requestId }),
          {
            once: true,
          }
        );
    }
    return result;
  }

  clearFilesystem(): void {
    this.send({ type: 'clear-filesystem' });
  }

  /**
   * Ask the worker for the canonical chat history of a scoop. The
   * worker translates from the live `AgentMessage[]` and replies with
   * a `scoop-messages-replaced` event the panel handler can swap in.
   * Fire-and-forget — the worker may also no-op if the scoop is gone
   * or has no history yet.
   */
  requestScoopMessages(scoopJid: string): void {
    this.send({ type: 'request-scoop-messages', scoopJid } as PanelToOffscreenMessage);
  }

  /**
   * Side-effect-free transcript accessor. Distinct from
   * {@link requestScoopMessages}, which mutates the chat panel via
   * `scoop-messages-replaced`. The worker replies with a
   * `scoop-transcript` envelope carrying the same `requestId` so this
   * Promise can resolve cleanly without touching panel state. Used by
   * the scoop-switcher's scope-label tooltip. Resolves to an empty
   * string on timeout or unknown scoop.
   */
  async getScoopTranscript(scoopJid: string): Promise<string> {
    const requestId = `tr-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reply = new Promise<string>((resolve) => {
      this.pendingTranscriptRequests.set(requestId, resolve);
    });
    this.send({
      type: 'request-scoop-transcript',
      requestId,
      scoopJid,
    } as PanelToOffscreenMessage);
    const result = await Promise.race([
      reply,
      new Promise<string>((resolve) => setTimeout(() => resolve(''), 5000)),
    ]);
    this.pendingTranscriptRequests.delete(requestId);
    return result;
  }

  /**
   * Side-effect-free chat-messages fetch for a specific scoop. Returns
   * the full ChatMessage[] without mutating the local panel state.
   * Used by the tray leader to serve follower scoop-select requests.
   */
  async getMessagesForScoop(scoopJid: string): Promise<ScoopMessagesReplacedMsg['messages']> {
    const requestId = `cm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reply = new Promise<ScoopMessagesReplacedMsg['messages']>((resolve) => {
      this.pendingChatMessagesRequests.set(requestId, resolve);
    });
    this.send({
      type: 'request-scoop-chat-messages',
      requestId,
      scoopJid,
    } as PanelToOffscreenMessage);
    let timedOut = false;
    const result = await Promise.race([
      reply,
      new Promise<ScoopMessagesReplacedMsg['messages']>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve([]);
        }, 5000)
      ),
    ]);
    this.pendingChatMessagesRequests.delete(requestId);
    if (timedOut) log.warn('getMessagesForScoop timed out', { scoopJid });
    return result;
  }

  /**
   * Gate an action through the kernel's sudo policy + broker (issue #2062).
   * Waits on a human, so the window is generous; a kernel that never answers
   * resolves `deny`.
   */
  async requestSudoApproval(
    request: import('../sudo/types.js').SudoRequest,
    timeoutMs = 10 * 60 * 1000
  ): Promise<import('../sudo/types.js').SudoDecision> {
    const requestId = `sudo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reply = new Promise<import('../sudo/types.js').SudoDecision>((resolve) => {
      this.pendingSudoRequests.set(requestId, resolve);
    });
    this.send({ type: 'request-sudo-approval', requestId, request } as PanelToOffscreenMessage);
    const result = await Promise.race([
      reply,
      new Promise<import('../sudo/types.js').SudoDecision>((resolve) =>
        setTimeout(() => resolve({ decision: 'deny', reason: 'unavailable' }), timeoutMs)
      ),
    ]);
    this.pendingSudoRequests.delete(requestId);
    return result;
  }

  /**
   * Session-stats pull: total session cost + per-scoop context-window
   * fill. Resolves `null` on timeout (the UI keeps its last values).
   */
  async getSessionStats(): Promise<SessionStats | null> {
    const requestId = `st-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const reply = new Promise<SessionStats>((resolve) => {
      this.pendingStatsRequests.set(requestId, resolve);
    });
    this.send({ type: 'request-session-stats', requestId } as PanelToOffscreenMessage);
    const result = await Promise.race([
      reply,
      new Promise<SessionStats | null>((resolve) => setTimeout(() => resolve(null), 5000)),
    ]);
    this.pendingStatsRequests.delete(requestId);
    return result;
  }

  /** Request full state from offscreen. Retries until state arrives. */
  requestState(): void {
    this.send({ type: 'request-state' });

    // Retry every 500ms until we get state or 10s passes
    let attempts = 0;
    this.stateRetryTimer = setInterval(() => {
      attempts++;
      if (this.ready || attempts > 20) {
        if (this.stateRetryTimer) {
          clearInterval(this.stateRetryTimer);
          this.stateRetryTimer = null;
        }
        return;
      }
      log.debug('Retrying request-state', { attempt: attempts });
      this.send({ type: 'request-state' });
    }, 500);
  }

  /** Whether the offscreen engine has reported ready. */
  isReady(): boolean {
    return this.ready;
  }

  // -------------------------------------------------------------------------
  // Internal
  // -------------------------------------------------------------------------

  private sprinkleOpHandler: ((payload: unknown) => void) | null = null;
  private forwardLickHandler: ((event: LickEvent) => void) | null = null;

  /**
   * Send a sprinkle lick event to the offscreen orchestrator. `origin` names
   * where the lick came from — the forwarding label for a follower-relayed
   * lick, and the work unit whose transcript raised it, which is how an
   * untargeted inline-dip lick reaches the cone that rendered the dip instead
   * of the oldest one.
   */
  sendSprinkleLick(
    sprinkleName: string,
    body: unknown,
    targetScoop?: string,
    origin?: SprinkleLickOrigin
  ): void {
    this.send({
      type: 'sprinkle-lick',
      sprinkleName,
      body,
      targetScoop,
      origin,
    } as PanelToOffscreenMessage);
  }

  /**
   * Forward a `tool_ui` dip lick (or the reserved `__mounted` ack) into
   * the worker realm where `toolUIRegistry.handleAction` lives. Without
   * this route the dip would resolve against an empty page-side registry
   * and the tool (e.g. `mount`) would hang on its own timeout. The
   * envelope mirrors the extension's `tool-ui-action` shape so the same
   * `handleToolUIAction` consumer serves both runtimes.
   */
  sendToolUiAction(requestId: string, action: string, data?: unknown): void {
    this.send({
      type: 'tool-ui-action',
      requestId,
      action,
      data,
    } as PanelToOffscreenMessage);
  }

  /**
   * Relay a webhook event from the page-side `LeaderTrayManager` into the
   * worker-side `LickManager`. The leader receives `webhook.event` control
   * messages from the Cloudflare tray; this method forwards them across the
   * bridge so the lick manager (which lives in the kernel worker post-refactor)
   * can route to the registered scoop.
   *
   * Resolves with the delivery's disposition (#2524) so the leader can tell the
   * tray worker whether a unit was woken, or `null` when the worker does not
   * answer inside {@link WEBHOOK_DELIVERY_ACK_TIMEOUT_MS} — silence is not
   * evidence of a drop, and the caller must fall back to the legacy receipt.
   */
  async sendWebhookEvent(
    webhookId: string,
    headers: Record<string, string>,
    body: unknown
  ): Promise<WebhookDeliveryDisposition | null> {
    const requestId = `wh-${uid()}`;
    const ack = new Promise<WebhookDeliveryDisposition>((resolve) => {
      this.pendingWebhookDeliveries.set(requestId, resolve);
    });
    this.send({
      type: 'lick-webhook-event',
      webhookId,
      headers,
      body,
      requestId,
    } as PanelToOffscreenMessage);
    try {
      return await Promise.race([
        ack,
        new Promise<null>((resolve) =>
          setTimeout(() => resolve(null), WEBHOOK_DELIVERY_ACK_TIMEOUT_MS)
        ),
      ]);
    } finally {
      this.pendingWebhookDeliveries.delete(requestId);
    }
  }

  /** Standalone follower: tell the worker to forward (or stop forwarding) licks. */
  sendSetFollowerForwarding(enabled: boolean): void {
    this.send({ type: 'set-follower-forwarding', enabled } as PanelToOffscreenMessage);
  }

  /** Standalone leader: inject a follower-forwarded lick into the worker's LickManager. */
  sendForwardedLick(event: LickEvent): void {
    this.send({ type: 'inject-forwarded-lick', event } as PanelToOffscreenMessage);
  }

  /** Register the page-side handler the worker's forward-lick messages dispatch into. */
  setForwardLickHandler(handler: ((event: LickEvent) => void) | null): void {
    this.forwardLickHandler = handler;
  }

  /**
   * Relay a cherry host event from the page-side `LeaderSyncManager` into the
   * worker-side `LickManager`. The leader receives `cherry.host_event` over a
   * follower's data channel (its embedded cherry host page called
   * `emitHostEvent`); this method forwards it across the bridge so the lick
   * manager (kernel worker) can emit a `'cherry'` lick to the cone.
   * Fire-and-forget — no ack expected.
   */
  sendCherryHostEvent(cherryRuntimeId: string | undefined, name: string, detail?: unknown): void {
    this.send({
      type: 'lick-cherry-host-event',
      cherryRuntimeId,
      name,
      detail,
    } as PanelToOffscreenMessage);
  }

  /**
   * Forward a preview-bridge lifecycle lick (`'preview'`) to the worker-side
   * LickManager. The page-side `LeaderSyncManager` builds the event on a
   * bridged-preview visitor connect/disconnect. Fire-and-forget — no ack.
   */
  sendPreviewLick(event: LickEvent): void {
    this.send({
      type: 'lick-preview',
      event: event as unknown as ForwardedLickEvent,
    } as PanelToOffscreenMessage);
  }

  /** Register a handler for sprinkle-op messages from the offscreen proxy. */
  setSprinkleOpHandler(handler: (payload: unknown) => void): void {
    this.sprinkleOpHandler = handler;
  }

  /**
   * Send a raw `PanelToOffscreenMessage` over the wire. Used by
   * `installPageStorageSync` to forward `local-storage-{set,remove,clear}`
   * events to the worker. Marked `@internal` because higher-level
   * facade methods cover normal traffic; this is for cases where the
   * page needs to push a typed envelope outside the orchestrator-shim API.
   */
  sendRaw(message: PanelToOffscreenMessage): void {
    this.send(message);
  }

  private setupMessageListener(): void {
    this.transport.onMessage((msg) => {
      if (msg.source !== 'offscreen') return;
      const payload = msg.payload as { type?: string };
      if (payload?.type === 'sprinkle-op' && this.sprinkleOpHandler) {
        this.sprinkleOpHandler(payload);
      } else {
        this.handleOffscreenMessage(msg.payload as OffscreenToPanelMessage | StateSnapshotMsg);
      }
    });
  }

  private handleOffscreenMessage(msg: OffscreenToPanelMessage | StateSnapshotMsg): void {
    if (this.applySurfacePush(msg)) return;
    switch (msg.type) {
      case 'offscreen-ready':
        if (this.ready) {
          // Offscreen restarted while panel was open (e.g. MV3 SW killed and
          // recreated the offscreen doc). Reset so the state-snapshot handler
          // treats the next snapshot as a first-ready and fires onReady again.
          log.warn('Offscreen restarted — re-requesting state');
          this.ready = false;
        } else {
          log.info('Offscreen engine ready');
        }
        this.send({ type: 'request-state' });
        break;

      case 'agent-event':
        this.handleAgentEvent(msg as AgentEventMsg);
        break;

      case 'scoop-status':
        this.handleScoopStatus(msg as ScoopStatusMsg);
        break;

      case 'compaction-state':
        this.handleCompactionState(msg as CompactionStateMsg);
        break;

      case 'clear-chat-ack': {
        const resolve = this.pendingClearAcks.get(msg.requestId);
        if (resolve) {
          this.pendingClearAcks.delete(msg.requestId);
          resolve();
        }
        break;
      }

      case 'lick-webhook-delivery': {
        const resolve = this.pendingWebhookDeliveries.get(msg.requestId);
        if (resolve) {
          this.pendingWebhookDeliveries.delete(msg.requestId);
          resolve(msg.disposition);
        }
        break;
      }

      case 'agent-spawn-result': {
        this.handleAgentSpawnResult(msg);
        break;
      }

      case 'set-scoop-model-ack':
        this.handleScoopModelAck(msg);
        break;

      case 'set-thinking-level-ack':
        this.handleThinkingLevelAck(msg);
        break;

      case 'user-message-ack':
        this.handleUserMessageAck(msg);
        break;

      case 'scoop-created':
        this.handleScoopCreated(msg as ScoopCreatedMsg);
        break;

      case 'scoop-list':
        this.handleScoopList(msg as ScoopListMsg);
        break;

      case 'state-snapshot':
        this.handleStateSnapshot(msg as StateSnapshotMsg);
        break;

      case 'error':
        this.handleError(msg as ErrorMsg);
        break;

      case 'lick-backpressure':
        this.callbacks.onLickBackpressure?.(msg.scoopJid, {
          count: msg.count,
          waitingMs: msg.waitingMs,
        });
        break;

      case 'incoming-message':
        this.handleIncomingMessage(msg as IncomingMessageMsg);
        break;

      case 'message-updated':
        this.handleMessageUpdated(msg as MessageUpdatedMsg);
        break;

      case 'scoop-messages-replaced': {
        const m = msg as ScoopMessagesReplacedMsg;
        this.resyncStreamPointer(m.scoopJid, m.messages);
        this.callbacks.onScoopMessagesReplaced?.(m.scoopJid, m.messages, m.queuedIds);
        break;
      }

      case 'scoop-transcript': {
        const m = msg as ScoopTranscriptMsg;
        const resolve = this.pendingTranscriptRequests.get(m.requestId);
        if (resolve) {
          this.pendingTranscriptRequests.delete(m.requestId);
          resolve(m.transcript);
        }
        break;
      }

      case 'scoop-chat-messages': {
        const m = msg as ScoopChatMessagesMsg;
        const resolve = this.pendingChatMessagesRequests.get(m.requestId);
        if (resolve) {
          this.pendingChatMessagesRequests.delete(m.requestId);
          resolve(m.messages);
        }
        break;
      }

      case 'sudo-approval': {
        const m = msg as SudoApprovalMsg;
        const resolve = this.pendingSudoRequests.get(m.requestId);
        if (resolve) {
          this.pendingSudoRequests.delete(m.requestId);
          resolve(m.decision);
        }
        break;
      }

      case 'session-stats': {
        const m = msg as SessionStatsMsg;
        const resolve = this.pendingStatsRequests.get(m.requestId);
        if (resolve) {
          this.pendingStatsRequests.delete(m.requestId);
          resolve({
            totalCost: m.totalCost,
            burnRate: m.burnRate,
            fills: m.fills,
            models: m.models ?? [],
            scoops: m.scoops ?? [],
            // Absent stays absent: a metered provider must reach the floatbar
            // and the monitor with NO budget key at all, which is what keeps
            // their `$` headline.
            ...(m.budget ? { budget: m.budget } : {}),
          });
        }
        break;
      }

      case 'tray-runtime-status': {
        const m = msg as TrayRuntimeStatusMsg;
        applyTrayRuntimeStatusSnapshot(m.leader, m.follower);
        break;
      }

      case 'forward-lick':
        this.forwardLickHandler?.(msg.event as unknown as LickEvent);
        break;
    }
  }

  /**
   * Terminal session events and computer list/frame pushes. Kept out of
   * {@link handleOffscreenMessage} so that switch stays under the line cap.
   */
  private applySurfacePush(msg: OffscreenToPanelMessage | StateSnapshotMsg): boolean {
    if (msg.type === 'computers') {
      getComputersStore().applyList(msg);
      return true;
    }
    if (msg.type === 'computer-frame') {
      getComputersStore().applyFrame(msg);
      return true;
    }
    switch (msg.type) {
      case 'terminal-status':
      case 'terminal-output':
      case 'terminal-media-preview':
      case 'terminal-exit':
      case 'terminal-cleared':
      case 'terminal-mode': {
        for (const handler of this.terminalEventListeners) {
          try {
            handler(msg);
          } catch (err) {
            log.error('terminal event listener error', {
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        return true;
      }
      default:
        return false;
    }
  }

  private handleAgentSpawnResult(msg: AgentSpawnResultMsg): void {
    const pending = this.pendingAgentSpawnRequests.get(msg.requestId);
    if (!pending) return;
    this.pendingAgentSpawnRequests.delete(msg.requestId);
    if (msg.ok) pending.resolve(msg.result);
    else pending.reject(new Error(msg.error));
  }

  // -------------------------------------------------------------------------
  // Terminal event subscribers
  // -------------------------------------------------------------------------

  private terminalEventListeners = new Set<(event: TerminalEventMsg) => void>();

  /**
   * Subscribe to inbound terminal session events. Returns an
   * unsubscribe function. Used by `TerminalSessionClient` and any
   * future panel-side terminal-view to receive output / media-
   * preview / status / exit envelopes routed by session id.
   */
  onTerminalEvent(handler: (event: TerminalEventMsg) => void): () => void {
    this.terminalEventListeners.add(handler);
    return () => this.terminalEventListeners.delete(handler);
  }

  /**
   * Re-sync the panel's streaming pointer with a canonical replay.
   *
   * A mid-turn rehydrate (thawing a frozen session, switching scoops, or
   * an HMR/reload remount) replaces the thread via `scoop-messages-replaced`.
   * The synthetic message id we had been streaming into is no longer in the
   * rebuilt thread, so the next live `text_delta` would target a vanished
   * bubble and `WcChatController` drops it silently — leaving a perpetual
   * "working" spinner that never renders the reply (issue #959).
   *
   * Mirror the bridge's own rebuild logic: adopt the replay's streaming
   * assistant message id so subsequent (incremental) deltas keep extending
   * that exact bubble, otherwise forget the pointer so the next delta opens
   * a fresh `message_start`. The streaming assistant is usually the tail, but
   * a prompt or lick queued mid-turn is buffered AFTER it, so scan backward
   * for the last streaming assistant rather than assuming it is the final
   * entry.
   */
  private resyncStreamPointer(
    scoopJid: string,
    messages: ScoopMessagesReplacedMsg['messages']
  ): void {
    let streamingId: string | undefined;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i];
      if (m.role === 'assistant' && m.isStreaming) {
        streamingId = m.id;
        break;
      }
    }
    if (streamingId !== undefined) {
      this.currentMessageId.set(scoopJid, streamingId);
    } else {
      this.currentMessageId.delete(scoopJid);
    }
  }

  /**
   * Move a scoop's in-flight tool count and report the phase it lands in.
   * `delta` of `null` resets the count (turn boundaries), which is what stops
   * a turn that died mid-tool from stranding the tab on `tool` forever.
   */
  private trackToolPhase(scoopJid: string, delta: number | null): void {
    const before = this.toolDepth.get(scoopJid) ?? 0;
    const after = delta === null ? 0 : Math.max(0, before + delta);
    if (after === 0) this.toolDepth.delete(scoopJid);
    else this.toolDepth.set(scoopJid, after);
    // Only the zero crossing changes the phase; nested tool calls do not.
    if (before > 0 === after > 0) return;
    this.callbacks.onScoopPhaseChange?.(scoopJid, after > 0 ? 'tool' : 'thinking');
  }

  /**
   * `tool_ui` / `tool_ui_done` / `tool_progress` → UI events. Split out of
   * `handleAgentEvent` to keep that switch under the complexity cap.
   */
  private handleToolUiAgentEvent(msg: AgentEventMsg): void {
    // A card ROUTED to another unit (a scoop's approval shown in its owning
    // cone, #2312) must not touch that unit's streaming bookkeeping: the
    // originating scoop still owns this `scoopJid`, and its own
    // `response_done` / `turn_end` will arrive under it. Opening a
    // `message_start` on the cone here would leave a synthetic, never-closed
    // assistant stream — and the cone's own completion could clear the
    // pointer before `tool_ui_done`, stranding the mounted card. The dip is
    // appended to the thread column and disposed by `requestId`, so it needs
    // no real message anchor: a stable synthetic id is enough.
    if (msg.displayScoopJid) {
      const routedId = `tool-ui-${msg.requestId ?? ''}`;
      if (msg.eventType === 'tool_ui') {
        this.emitToUI({
          type: 'tool_ui',
          messageId: routedId,
          toolName: msg.toolName ?? '',
          requestId: msg.requestId ?? '',
          html: msg.html ?? '',
        });
      } else if (msg.eventType === 'tool_ui_done') {
        this.emitToUI({
          type: 'tool_ui_done',
          messageId: routedId,
          requestId: msg.requestId ?? '',
        });
      }
      return;
    }
    if (msg.eventType === 'tool_ui') {
      let msgId = this.currentMessageId.get(msg.scoopJid);
      if (!msgId) {
        msgId = `scoop-${msg.scoopJid}-${uid()}`;
        this.currentMessageId.set(msg.scoopJid, msgId);
        this.emitToUI({ type: 'message_start', messageId: msgId });
      }
      this.emitToUI({
        type: 'tool_ui',
        messageId: msgId,
        toolName: msg.toolName ?? '',
        requestId: msg.requestId ?? '',
        html: msg.html ?? '',
      });
      return;
    }
    const msgId = this.currentMessageId.get(msg.scoopJid);
    if (!msgId) return;
    if (msg.eventType === 'tool_ui_done') {
      this.emitToUI({ type: 'tool_ui_done', messageId: msgId, requestId: msg.requestId ?? '' });
    } else if (msg.progress) {
      this.emitToUI({
        type: 'tool_progress',
        messageId: msgId,
        toolName: msg.toolName ?? '',
        progress: msg.progress,
        toolCallId: msg.toolCallId,
      });
    }
  }

  private handleAgentEvent(msg: AgentEventMsg): void {
    // Per-scoop activity ping fires BEFORE the selection gate so the
    // host can move the navbar eyes onto a non-selected scoop that is
    // actively streaming. The gate below still controls which scoop's
    // thread renders.
    switch (msg.eventType) {
      case 'text_delta':
      case 'tool_start':
      case 'tool_ui':
      case 'turn_end':
        this.callbacks.onScoopActivity?.(msg.scoopJid);
        break;
    }

    // Busy-phase bookkeeping also has to precede the selection gate: the tab
    // for a scoop the user is NOT looking at still has to shape its pin. Note
    // `tool_end` is deliberately absent from the activity ping above (it is
    // not new output to point the eyes at) but is essential here.
    switch (msg.eventType) {
      case 'tool_start':
        this.trackToolPhase(msg.scoopJid, 1);
        break;
      case 'tool_end':
        this.trackToolPhase(msg.scoopJid, -1);
        break;
      case 'turn_end':
        this.trackToolPhase(msg.scoopJid, null);
        break;
    }

    // An interactive card can be ROUTED away from its origin (#2312): the
    // gate follows where it is DISPLAYED, not where it came from. Every other
    // event type leaves `displayScoopJid` unset, so this is a no-op for them.
    const displayJid = msg.displayScoopJid ?? msg.scoopJid;
    if (displayJid !== this.selectedScoopJid) {
      // Interactive cards and progress ticks stay with the displayed unit: a
      // follower holds them per connection, not per unit.
      this.translateTranscriptEvent(msg, this.backgroundMessageId, (event) =>
        this.emitBackground(msg.scoopJid, event)
      );
      return;
    }

    switch (msg.eventType) {
      case 'tool_ui':
      case 'tool_ui_done':
      case 'tool_progress':
        this.handleToolUiAgentEvent(msg);
        break;
      default:
        this.translateTranscriptEvent(msg, this.currentMessageId, (event) => this.emitToUI(event));
    }
  }

  /**
   * Turn one kernel agent event into the transcript events a thread renders.
   * `ids` holds the open assistant message per unit and `emit` is where the
   * result goes — the displayed thread, or the followers mirroring a unit this
   * page is not displaying. One translation, so the two cannot drift.
   */
  private translateTranscriptEvent(
    msg: AgentEventMsg,
    ids: Map<string, string>,
    emit: (event: UIAgentEvent) => void
  ): void {
    const openMessage = (): string => {
      let msgId = ids.get(msg.scoopJid);
      if (!msgId) {
        msgId = `scoop-${msg.scoopJid}-${uid()}`;
        ids.set(msg.scoopJid, msgId);
        emit({ type: 'message_start', messageId: msgId });
      }
      return msgId;
    };

    switch (msg.eventType) {
      case 'text_delta':
        emit({ type: 'content_delta', messageId: openMessage(), text: msg.text ?? '' });
        break;

      case 'tool_start':
        emit({
          type: 'tool_use_start',
          messageId: openMessage(),
          toolName: msg.toolName ?? '',
          toolInput: msg.toolInput,
          toolCallId: msg.toolCallId,
        });
        break;

      case 'tool_end': {
        const msgId = ids.get(msg.scoopJid);
        if (msgId) {
          emit({
            type: 'tool_result',
            messageId: msgId,
            toolName: msg.toolName ?? '',
            result: msg.toolResult ?? '',
            isError: msg.isError,
            toolCallId: msg.toolCallId,
          });
        }
        break;
      }

      case 'response_done': {
        const msgId = ids.get(msg.scoopJid);
        if (msgId) {
          emit({ type: 'content_done', messageId: msgId, model: msg.model, usage: msg.usage });
          ids.delete(msg.scoopJid);
        }
        break;
      }

      case 'turn_end': {
        const msgId = ids.get(msg.scoopJid) ?? `done-${msg.scoopJid}-${uid()}`;
        ids.delete(msg.scoopJid);
        emit({ type: 'turn_end', messageId: msgId });
        break;
      }
    }
  }

  /**
   * A unit changes sink when the selection moves, mid-turn included. Each sink
   * opens its own assistant message, so the one the OTHER sink left open has to
   * be closed for the followers, or they keep a bubble streaming forever beside
   * the one the new sink is about to open.
   */
  private handOverOpenMessages(previous: string | null, next: string | null): void {
    const close = (scoopJid: string, messageId: string | undefined): void => {
      if (messageId) this.emitBackground(scoopJid, { type: 'content_done', messageId });
    };
    if (previous) close(previous, this.currentMessageId.get(previous));
    if (next) {
      close(next, this.backgroundMessageId.get(next));
      this.backgroundMessageId.delete(next);
    }
  }

  /** Subscribe to transcript events of units this page is not displaying. */
  onBackgroundUnitEvent(listener: (scoopJid: string, event: UIAgentEvent) => void): () => void {
    this.backgroundEventListeners.add(listener);
    return () => this.backgroundEventListeners.delete(listener);
  }

  private emitBackground(scoopJid: string, event: UIAgentEvent): void {
    for (const listener of this.backgroundEventListeners) {
      try {
        listener(scoopJid, event);
      } catch (err) {
        log.error('Background listener error', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  /**
   * Surface a compaction round as its own transcript row (#1985) via the
   * dedicated `compaction_notice` event.
   *
   * This used to fake an assistant turn (`message_start` → `content_delta` →
   * `content_done`). Two things were wrong with that. The `message_start`
   * made `WcChatController` declare the cone busy and nothing ever cleared it
   * — `content_done` does not, no `turn_end` follows a notice, and a live
   * float's scoop-status broadcasts only fire on a CHANGE, which an idle round
   * never causes because it never leaves `ready`. Every later submission then
   * parked in the queued stack while the agent answered it anyway, and the
   * bubbles surfaced dozens of rows after their own replies. The notice was
   * also prose on the wire, so it could not be restyled, retracted, or
   * rendered by a follower that words things differently (#2843).
   *
   * One row per ROUND, and the phase→row decision belongs to
   * `CompactionRowTracker` so the kernel's persisted copy of the same row
   * cannot disagree with the rendered one.
   */
  private renderCompactionNotice(
    scoopJid: string,
    state: CompactionState,
    detail: CompactionNoticeDetail,
    rowId?: string
  ): void {
    // The tracker runs BEFORE the selection check so a round that spans a
    // scoop switch still closes its own id out; the row itself belongs to the
    // selected thread only.
    const action = this.compactionRows.apply(scoopJid, state, detail, rowId);
    if (!action) return;
    if (scoopJid !== this.selectedScoopJid) return;
    this.emitToUI({
      type: 'compaction_notice',
      messageId: action.messageId,
      // A retraction rides the same event: `discarded` is what tells the chat
      // controller to REMOVE the row rather than relabel it.
      marker:
        action.kind === 'retract' ? { trigger: detail.trigger, state: 'discarded' } : action.marker,
    });
  }

  /** Decode one compaction phase and hand it to both the host and the thread. */
  private handleCompactionState(msg: CompactionStateMsg): void {
    const detail: CompactionNoticeDetail = {
      trigger: msg.trigger ?? 'threshold',
      ...(msg.transcriptPath ? { transcriptPath: msg.transcriptPath } : {}),
      ...(msg.failure ? { failure: msg.failure } : {}),
      ...(msg.roundId ? { roundId: msg.roundId } : {}),
    };
    this.callbacks.onCompactionStateChange?.(msg.scoopJid, msg.state, detail);
    // `msg.rowId` is the kernel's id for this round's row — the one it
    // persists and replays. Adopting it keeps the rendered seam and the
    // restored one the same row; without it, a panel that mounted mid-round
    // would append a second seam next to the replayed one (#2843).
    this.renderCompactionNotice(msg.scoopJid, msg.state, detail, msg.rowId);
  }

  private handleScoopStatus(msg: ScoopStatusMsg): void {
    const previous = this.scoopStatuses.get(msg.scoopJid);
    this.scoopStatuses.set(msg.scoopJid, msg.status);
    // A CHANGED status is a turn boundary, and every boundary clears the tool
    // count: a turn always opens in `thinking`, and one that ends — cleanly or
    // by erroring mid-tool — must not strand the next turn on a stale `tool`.
    // Same rising-edge reset `WcChatController.setProcessing` performs for the
    // focused thread. A repeated identical broadcast is NOT a boundary, so it
    // cannot yank the phase out from under a tool that is still running.
    if (previous !== msg.status) this.trackToolPhase(msg.scoopJid, null);
    this.callbacks.onStatusChange(msg.scoopJid, msg.status);
  }

  private handleScoopCreated(msg: ScoopCreatedMsg): void {
    const scoop = this.msgScoopToRegistered(msg.scoop);
    // Remove optimistic entry (same name, different JID) and add the real one
    this.scoops = this.scoops.filter((s) => s.name !== scoop.name || s.jid === scoop.jid);
    if (!this.scoops.find((s) => s.jid === scoop.jid)) {
      this.scoops.push(scoop);
    }
    this.scoopStatuses.set(scoop.jid, msg.scoop.status);
    this.callbacks.onScoopCreated(scoop);
  }

  /** Mirror an applied per-cone model pick onto the panel's record copy. */
  /**
   * The held roster in the shape the roster callback carries. Used when the
   * panel mutates a record itself and has to announce it — the wire objects
   * are what `onScoopListUpdate` is typed on, and its consumers key off `jid`.
   */
  private wireScoops(): ScoopListMsg['scoops'] {
    return this.scoops.map((unit) => {
      // The per-unit model rides `config` on THIS boundary (the kernel projects
      // it there and `normalizeScoopRecord` lifts it back), so a roster
      // announcement that omitted it would not carry the very field the ack
      // just changed. `thinking` rides the same carrier.
      const model = modelFor(unit);
      const thinking = thinkingFor(unit);
      const config: ScoopSnapshotConfig = {
        ...unit.config,
        ...(model ? { modelId: model.id, modelProviderId: model.provider } : {}),
        ...(thinking.level ? { thinkingLevel: thinking.level } : {}),
        ...(thinking.effortOverride ? { effortOverride: thinking.effortOverride } : {}),
      };
      return {
        jid: unit.jid,
        name: unit.name,
        folder: unit.folder,
        parentId: unit.parentJid,
        assistantLabel: unit.assistantLabel,
        status: this.scoopStatuses.get(unit.jid) ?? 'ready',
        ...(Object.keys(config).length > 0 ? { config } : {}),
      };
    });
  }

  private handleScoopModelAck(msg: SetScoopModelAckMsg): void {
    if (msg.applied) {
      const scoop = this.getScoop(msg.scoopJid);
      if (scoop) {
        scoop.model = msg.model ? { ...msg.model } : undefined;
        // The roster CHANGED, so say so. Mutating the record in place and
        // telling nobody left every reader that holds a roster — the tab
        // strip, the model pill, and the `model.state` a follower is answered
        // with (#2382 PR C) — describing the model this unit ran on before the
        // pick. The ack below resolves immediately after, and the broadcast it
        // triggers has to see the new value.
        this.callbacks.onScoopListUpdate(this.wireScoops());
      }
    }
    this.pendingModelAcks.get(msg.requestId)?.(msg.applied);
  }

  /**
   * Level and effort the agent will put on the next request, from the last
   * thinking ack. Absent until a set has completed.
   */
  getStreamThinking(jid: string): { level: ThinkingLevel; effortOverride?: string } | undefined {
    return this.streamThinkingByUnit.get(jid);
  }

  private handleThinkingLevelAck(msg: SetThinkingLevelAckMsg): void {
    if (msg.applied) {
      const scoop = this.getScoop(msg.scoopJid);
      // Mirror onto the record's `thinking` (#2310), where the kernel now
      // keeps it — the panel copy must agree or the brain icon rehydrates
      // from a value the kernel no longer has.
      if (scoop) {
        setUnitThinking(
          scoop,
          msg.level === undefined
            ? undefined
            : { level: msg.level as ThinkingLevel, effortOverride: msg.effortOverride }
        );
      }
      if (msg.resolvedLevel) {
        this.streamThinkingByUnit.set(msg.scoopJid, {
          level: msg.resolvedLevel === 'max' ? 'xhigh' : msg.resolvedLevel,
          ...(msg.resolvedEffortOverride ? { effortOverride: msg.resolvedEffortOverride } : {}),
        });
      }
    }
    this.pendingThinkingAcks.get(msg.requestId)?.(msg.applied);
  }

  private handleUserMessageAck(msg: UserMessageAckMsg): void {
    const pending = this.pendingUserMessageAcks.get(msg.requestId);
    if (!pending) return;
    if (msg.ok) {
      pending.resolve();
      return;
    }
    const reason = msg.error?.trim() || 'the kernel refused the message';
    // A typed refusal keeps its code, so the tray leader can forward it to the
    // follower that sent the prompt (`user_message_ack.code`).
    const code = turnRefusalCodeOf(msg);
    pending.reject(code ? new TurnRefusedError(reason, code) : new Error(reason));
  }

  private handleScoopList(msg: ScoopListMsg): void {
    this.scoops = msg.scoops.map((s) => this.msgScoopToRegistered(s));
    for (const s of msg.scoops) {
      this.scoopStatuses.set(s.jid, s.status);
    }
    this.callbacks.onScoopListUpdate(msg.scoops);
  }

  private handleStateSnapshot(msg: StateSnapshotMsg): void {
    log.info('Received state snapshot', { scoopCount: msg.scoops.length });

    this.scoops = msg.scoops.map((s) => this.msgScoopToRegistered(s));
    for (const s of msg.scoops) {
      this.scoopStatuses.set(s.jid, s.status);
    }

    if (msg.trayRuntimeStatus) {
      applyTrayRuntimeStatusSnapshot(msg.trayRuntimeStatus.leader, msg.trayRuntimeStatus.follower);
    }

    const isFirstReady = !this.ready;
    if (isFirstReady) {
      this.ready = true;
      if (this.stateRetryTimer) {
        clearInterval(this.stateRetryTimer);
        this.stateRetryTimer = null;
      }
    }

    this.callbacks.onScoopListUpdate(msg.scoops);

    if (isFirstReady) {
      this.callbacks.onReady?.();
    }
  }

  private handleError(msg: ErrorMsg): void {
    const event: UIAgentEvent = {
      type: 'error',
      error: msg.error,
      ...(msg.endTurn === false ? { endTurn: false } : {}),
    };
    if (msg.scoopJid === this.selectedScoopJid) this.emitToUI(event);
    // A failure is not an `agent-event`, so the background translation never
    // sees it. Without this a follower reading the unit got `ready` and no
    // error card: its prompt looked finished with no answer at all.
    else if (msg.scoopJid) this.emitBackground(msg.scoopJid, event);
  }

  private handleIncomingMessage(msg: IncomingMessageMsg): void {
    this.callbacks.onIncomingMessage(msg.scoopJid, msg.message);
  }

  private handleMessageUpdated(msg: MessageUpdatedMsg): void {
    this.callbacks.onMessageUpdate?.(msg.scoopJid, {
      messageId: msg.messageId,
      lickId: msg.lickId,
      lickState: msg.lickState,
    });
  }

  private msgScoopToRegistered(s: ScoopListMsg['scoops'][number]): RegisteredScoop {
    // `normalizeScoopRecord` lifts the wire's `config.modelId` /
    // `config.thinkingLevel` onto the record's `model` / `thinking` (#2310),
    // so panel code never reads the legacy config fields.
    return normalizeScoopRecord({
      jid: s.jid,
      name: s.name,
      folder: s.folder,
      // Ownership edge straight from the wire (#1666). It is REQUIRED on this
      // boundary — kernel and panel ship as one bundle — so there is no
      // sentinel owner to invent and no derived `isCone` flag to fall back on
      // (#2358).
      parentJid: s.parentId,
      requiresTrigger: s.parentId !== null,
      assistantLabel: s.assistantLabel,
      addedAt: new Date().toISOString(),
      // Carry the persisted-per-unit model + thinking through to the
      // panel-side `RegisteredScoop`. The kernel projects them from the
      // record into the historical `config` shape (`ScoopSnapshotConfig`);
      // `normalizeScoopRecord` lifts them back onto `model` / `thinking`
      // here, so panel code reads the same record fields the kernel does
      // (#2310) and the brain icon / model pill rehydrate per cone.
      ...(s.config ? { config: { ...s.config } } : {}),
    });
  }

  private emitToUI(event: UIAgentEvent): void {
    for (const cb of this.eventListeners) {
      try {
        cb(event);
      } catch (err) {
        log.error('Listener error', { error: err instanceof Error ? err.message : String(err) });
      }
    }
  }

  private send(payload: PanelToOffscreenMessage): void {
    if (this.locked) {
      this.emitToUI({
        type: 'error',
        error: 'This window is detached. Close it and use the detached tab.',
      });
      return;
    }
    this.transport.send(payload);
  }
}

function uid(): string {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/**
 * Mirror an offscreen tray status snapshot into the panel-side singletons
 * so `Layout.appendTrayMenu` and any other panel code reading
 * `getLeaderTrayRuntimeStatus` / `getFollowerTrayRuntimeStatus` sees the
 * same view as offscreen. The wire snapshot carries the full
 * `LeaderTraySession`, so consumers like the lick-WebSocket
 * `create_webhook` handler that read `session.webhookUrl` get real
 * values instead of falling back silently.
 */
function applyTrayRuntimeStatusSnapshot(
  leader: TrayLeaderStatusSnapshot,
  follower: TrayFollowerStatusSnapshot
): void {
  setLeaderTrayRuntimeStatus({
    state: leader.state,
    error: leader.error,
    reconnectAttempts: leader.reconnectAttempts,
    session: leader.session ? { ...leader.session } : null,
  });
  setFollowerTrayRuntimeStatus({
    state: follower.state,
    joinUrl: follower.joinUrl,
    trayId: follower.trayId,
    error: follower.error,
    lastError: follower.lastError,
    reconnectAttempts: follower.reconnectAttempts,
    attachAttempts: follower.attachAttempts,
    lastAttachCode: follower.lastAttachCode,
    connectingSince: follower.connectingSince,
    lastPingTime: follower.lastPingTime,
  });
}
