/**
 * Live boot for the WC shell (`?ui=wc`): spawns the kernel worker directly —
 * no legacy `Layout` — and wires its callbacks onto a `WcChatController` and
 * the shell's scoop switcher. Phase 1 scope is the conversation loop:
 * composer → orchestrator prompt, agent events → thread, scoop switching.
 * Sprinkles, terminal, onboarding, tray, and sudo approvals still live only
 * in the legacy UI.
 */

import { clipUtf16, LAST_ACTIVITY_MAX } from '../../base/utf16-clip.js';
import type { BrowserAPI, CDPTransport } from '../../cdp/index.js';
import {
  type FeatureFlagFloat,
  getFeatureFlagFloat,
  isFeatureEnabled,
  onCentralFlagValuesUpdated,
} from '../../core/feature-flags.js';
import { isSevenRequired } from '../../core/seven-required.js';
import { installPageStorageSync } from '../../kernel/page-storage-sync.js';
import type { RemoteTerminalView } from '../../kernel/remote-terminal-view.js';
import { type SpawnedKernelHost, spawnKernelWorker } from '../../kernel/spawn.js';
import { formatBudgetResets } from '../../providers/provider-budget.js';
import type { RegisteredScoop } from '../../scoops/types.js';
import { registerTranscriptExportService } from '../../transcript/export-provider.js';
import {
  DefaultTranscriptExportService,
  type ExportServiceDeps,
} from '../../transcript/export-service.js';
import {
  registerProfileExportDeps,
  registerProfileExportRunner,
} from '../../transcript/profile-export-provider.js';
import {
  discardSnapshotIfUnindexed,
  readSnapshot,
  writeSnapshot,
} from '../../transcript/snapshot-store.js';
import { getStrictKnownSecretRedactor } from '../../transcript/strict-secret-client.js';
import type { Unsubscribe, WorkUnitClient, WorkUnitSummary } from '../../work-unit/client/types.js';
import { CanonicalSessionReader } from '../../work-unit/conversation/sessions.js';
import { WorkUnitConversationStore } from '../../work-unit/conversation/store.js';
import { ownerWorkspaceFor } from '../../work-unit/descriptor.js';
import { isRootUnit } from '../../work-unit/policy.js';
import type { WorkUnitWorkspace } from '../../work-unit/types.js';
import {
  guardedReload,
  installWorkerStaleAssetReloadListener,
} from '../boot/setup-preload-error-reload.js';
import { setupStandalonePrelude } from '../boot/setup-standalone-prelude.js';
import type { BootStageLogger } from '../boot/types.js';
import { OffscreenClient } from '../offscreen-client.js';
import { createPageProfileExportDeps } from '../profile-export-deps.js';
import type { UiRuntimeMode } from '../runtime-mode.js';
import { registerSixKernelStop } from '../six-upgrade-stop.js';
import type { ChatMessage } from '../types.js';
import { syncRestoringSessionNotice, threadColumnIsEmpty } from './restoring-session-notice.js';
import type { WcChatAttachment } from './wc-chat.js';
import type { WcChatController } from './wc-chat-controller.js';
import {
  createLeaderChatHost,
  DETACHED_CHAT_HOST,
  type LeaderChatHost,
  type WcChatHost,
} from './wc-chat-host.js';
import { wireConeActions } from './wc-cone-actions.js';
import { makeGelatiereCardFallback } from './wc-gelatiere-fallback.js';
import {
  createWcLiveCallbacks,
  ensureWorkUnitClient,
  type LickBackpressureState,
  type WcLiveWiring,
} from './wc-live-callbacks.js';
import { wireWcComposer } from './wc-live-composer.js';
import type { WelcomeInterceptHolder } from './wc-live-controller.js';
import { wireFreezerRail } from './wc-live-freezer.js';
import { createWcMonitorDeps } from './wc-live-monitor-deps.js';
import { setupSyncFsBootNonce } from './wc-live-sync-fs.js';
import { applyThreadContext } from './wc-live-thinking-hydration.js';
import { mountWcShell } from './wc-mount.js';
import { buildWcShellFrame, type WcShellRefs } from './wc-shell.js';
import {
  defaultRootOf,
  isReadOnlyRole,
  rootForSelection,
  switcherLabelFor,
  unitForContext,
  unitRoleFor,
  unitSlugFor,
} from './wc-unit-context.js';
import { createWorkbenchActivator, type WorkbenchActivator } from './wc-workbench.js';
import { wireFileMentions } from './wire-file-mentions.js';
import { attachMentionPreviewFs } from './wire-mention-previews.js';

export {
  createWcLiveCallbacks,
  type LickBackpressureState,
  type ScoopStatus,
  toSwitcherScoops,
  type WcLiveWiring,
} from './wc-live-callbacks.js';
export type { WelcomeInterceptHolder } from './wc-live-controller.js';
export { parseProcStatLine } from './wc-live-monitor-deps.js';
export {
  applyLeaderLocalThinkingChange,
  effortOverrideForAgent,
  metaThinkingForScoop,
  shouldSkipSessionHydration,
  thinkingLevelForAgent,
} from './wc-live-thinking-hydration.js';
export { scoopColor } from './wc-scoop-color.js';

/** Page-side VFS handles routed through the worker's `VfsRpcHost`. */
export interface WcPageVfs {
  reader: import('../../kernel/local-vfs-client.js').LocalVfsClient;
  writer: import('../../kernel/writable-vfs-client.js').WritableVfsClient;
}

/** Mutable boot state shared between the callbacks and the attach phase. */
export interface WcShellBoot {
  refs: WcShellRefs;
  wiring: WcLiveWiring;
  setClient(client: OffscreenClient): void;
  /**
   * Install the transport the chat wiring routes through (#2382 D2b): the
   * client it renders from, and the seam for what a client cannot do.
   *
   * Until then the shell holds {@link DETACHED_CHAT_HOST} and its own
   * kernel-backed adapter — a selection still renders its chrome, and the
   * four verbs that need a transport are dropped.
   */
  setChatTransport(client: WorkUnitClient, host: WcChatHost): void;
  getChatHost(): WcChatHost;
  selectScoop(unit: WorkUnitSummary): void;
  getSelected(): WorkUnitSummary | null;
  clearSelection(): void;
  /**
   * Hold the selected cone's queued pile before a non-selection surface
   * replaces the thread (the Freezer's thaw), so re-selecting that cone
   * restores it instead of the replay cancelling it. See `holdQueuedPile`.
   */
  holdQueuedPile(): void;
  /**
   * Render `id`'s transcript WITHOUT claiming the roster describes it.
   *
   * `selectScoop` is the normal path and takes a summary. A biscotto seat has
   * none — it is pinned to one thread and never sent `scoops.list`, which the
   * protocol calls out (`WorkUnitSnapshot.summary` is optional) — so this is
   * the transcript half of a selection with no chrome half.
   */
  watchUnit(id: string): void;
  getController(): WcChatController | null;
  setController(controller: WcChatController): void;
  /**
   * Wire the workbench's per-panel poller lifecycle. `wc-sprinkles.ts`'s
   * tool-panel dock-select/collapse listeners call `activate`/`deactivate`
   * directly; this setter's own job is only to replay `activate` for every
   * tool panel the restored dock-tree already placed (their pollers never
   * started, since the activator didn't exist yet when
   * `wireDockTreePersistence` ran).
   */
  setActivateSurface(activator: WorkbenchActivator): void;
  /**
   * Run `fn` once the kernel reports ready (immediately when it already has).
   * Wiring that reads worker state at attach time re-runs through this — an
   * RPC sent before the worker's hosts are installed is lost, not queued.
   */
  onClientReady(fn: () => void): void;
  /**
   * Leader boot. While set, an empty transcript says the session is still
   * being restored. Followers leave this unset; a cone with no history
   * stays blank once it is cleared.
   */
  setRestoringSessions(restoring: boolean): void;
}

/**
 * Park the live queued pile under the cone that owns `jid`, so a later
 * selection of that cone can hand it straight back. A unit missing from the
 * roster has no knowable owner (`rootForSelection` would fall back to the
 * DEFAULT root, which would silently read as "some other cone's pile"), so it
 * is held under its own jid — a hold only its own unit can claim.
 *
 * Must run BEFORE whatever replaces the thread: `loadMessages` cancels any
 * pile still live at that moment.
 */
function holdQueuedPile(args: {
  controller: WcChatController | null;
  held: Map<string, ChatMessage[]>;
  jid: string;
  roster: readonly WorkUnitSummary[];
}): void {
  const { controller, held, jid, roster } = args;
  const items = controller?.stashQueued() ?? [];
  if (items.length === 0) return;
  const unit = roster.find((u) => u.id === jid);
  const key = unit ? (rootForSelection(roster, unit)?.id ?? unit.id) : jid;
  held.set(key, [...(held.get(key) ?? []), ...items]);
}

/**
 * Decide what happens to the queued pile when the selection moves (#2354).
 *
 * The pile belongs to the CONE the user typed into, not to the tab that
 * happens to be on screen: every queued prompt was already handed to the
 * backend synchronously on send, and looking at a second cone is not a
 * retraction. So a switch never cancels — it HOLDS the pile, keyed by the
 * owning cone, and re-installs it the moment the user lands back on that
 * cone. Reconciling it against what the cone actually consumed while the user
 * was away is {@link WcChatController.restoreQueued}'s job.
 *
 * The hold is keyed by the OWNING CONE (see {@link holdQueuedPile}), not by
 * the unit being left: the queue belongs to the cone, so a hop between two of
 * its scoops must not re-key the hold onto a scoop jid that no destination
 * owner could ever match.
 *
 * Mutates `held` in place; the only way an entry leaves it is the user
 * returning to its cone, that cone dropping off the roster, or the user
 * dismissing the cards one by one.
 */
function reconcileQueueForSwitch(args: {
  controller: WcChatController | null;
  destination: string;
  held: Map<string, ChatMessage[]>;
  previousJid: string | null;
  roster: readonly WorkUnitSummary[];
}): void {
  const { controller, destination, held, previousJid, roster } = args;
  // Take the pile BEFORE the selection moves: the replay for the new unit
  // drops whatever is still live (and cancels it on the backend through
  // `onQueuedCancel`), which is right for a session reload and wrong for a
  // switch — the prompts were queued against the unit we are leaving.
  if (previousJid && previousJid !== destination) {
    holdQueuedPile({ controller, held, jid: previousJid, roster });
  }
  // A cone whose pile is held is not on screen, so nothing can clear these but
  // the cone going away. Pruned only against a roster that demonstrably knows
  // the current selection — a transiently empty one must not eat live piles.
  if (roster.some((u) => u.id === destination)) {
    for (const key of [...held.keys()]) {
      if (!roster.some((u) => u.id === key)) held.delete(key);
    }
  }
  // Back on the cone that owns a pile: hand it to the controller, which
  // re-installs it after the replay lands. Anywhere else — a scoop of this
  // cone, another cone entirely — the hold simply stays put.
  const returning = held.get(destination);
  if (returning) {
    held.delete(destination);
    controller?.restoreQueued(returning);
  }
}

/**
 * A re-pointable subscription to ONE unit's transcript.
 *
 * Every replay the kernel produces for the watched unit arrives here — the one
 * a selection asks for AND the ones it pushes on its own (a new session, a
 * compaction, a freezer restore), which used to reach the shell through
 * `onScoopMessagesReplaced` in the callback bag (#2382).
 */
function createUnitWatcher(
  getClient: () => WorkUnitClient,
  load: (messages: readonly ChatMessage[], queuedIds?: readonly string[]) => void
): { watch(jid: string): void; shownUnitId(): string | null } {
  let watch: Unsubscribe | null = null;
  /**
   * The unit on screen. Not the same question as "what is selected": a
   * biscotto seat has a transcript and no summary to select (#2382 D2b), and
   * a replay that lands after the shown unit moved on describes the one we
   * left.
   */
  let shown: string | null = null;
  return {
    shownUnitId: () => shown,
    watch: (jid) => {
      // Re-pointing at the unit we are already watching would tear down a live
      // subscription and take a fresh SEED in its place — a second wholesale
      // render of the same transcript. A follower re-asserts its shown unit on
      // every roster push (every 5s), so this is load-bearing, not an
      // optimisation.
      if (shown === jid && watch) return;
      watch?.();
      shown = jid;
      // No seed suppression here: a selection asks for its snapshot BEFORE
      // re-pointing, and `subscribe` does not seed a listener that joins an
      // in-flight fetch — so what arrives is the fresh replay, once.
      watch = getClient().subscribe(jid, (event) => {
        if (event.type !== 'snapshot') return;
        if (shown !== jid) return;
        load(event.snapshot.messages as unknown as ChatMessage[], event.snapshot.queuedIds);
      });
    },
  };
}

/**
 * The workspace the workbench (file tree, terminal, memory) shows: the one
 * belonging to the cone that owns the selection (#2271).
 *
 * A record operation — the workspace lives on the record — so the selected
 * SUMMARY is resolved back to one here, at the leaf (#2382 D2a).
 *
 * **A selection the roster no longer knows clears itself.** Resolving a unit
 * that was dropped while it was on screen falls through to the FIRST root,
 * which would put another cone's files, terminal and memory under the dead
 * unit's chrome. Dropping the selection instead lets the next roster event
 * re-select (`ensureSelection`), and the caller gets the same default
 * workspace that selection will land on.
 */
export function workspaceForSelection(deps: {
  client: Pick<OffscreenClient, 'getScoop' | 'getScoops'>;
  clearSelection(): void;
  selectedId: string | undefined;
}): WorkUnitWorkspace {
  const { client, selectedId } = deps;
  const record = selectedId === undefined ? undefined : client.getScoop(selectedId);
  if (selectedId !== undefined && !record) deps.clearSelection();
  return ownerWorkspaceFor(client.getScoops(), record);
}

/**
 * The shell's SELECTION: what a click, a deep link or a transport frame does
 * when a unit becomes the one on screen (#2382 D2b).
 *
 * Transport-agnostic on purpose — it reads the client protocol and routes the
 * two things a protocol cannot do (cancelling a backend queue entry, reading
 * a record's reasoning level) through {@link WcChatHost}. Both floats call it:
 * a leader from its tab strip and its kernel callbacks, a follower from the
 * same strip and from the frames its leader sends.
 */
function createSelection(deps: {
  refs: WcShellRefs;
  client(): WorkUnitClient;
  host(): WcChatHost;
  controller(): WcChatController | null;
  workbench(): WorkbenchActivator | null;
  wiring(): WcLiveWiring;
  lickBackpressure: Map<string, LickBackpressureState>;
  watchUnit(id: string): void;
}): {
  selectScoop(unit: WorkUnitSummary): void;
  getSelected(): WorkUnitSummary | null;
  clear(): void;
  holdQueue(): void;
} {
  const { refs } = deps;
  let selected: WorkUnitSummary | null = null;
  /**
   * Queued piles held while their cone is off screen, keyed by the OWNING
   * CONE. Started as a hold for the read-only-scoop detour (#2312) and now
   * covers every switch: a prompt typed into a working cone is already
   * committed to that cone's backend queue, so walking over to another cone
   * must not throw it away. Each entry is handed back the moment its cone is
   * selected again.
   */
  const heldQueues = new Map<string, ChatMessage[]>();

  const selectScoop = (unit: WorkUnitSummary): void => {
    // The unit we are LEAVING, read before the assignment. It used to be the
    // panel's `selectedScoopJid`, which only a leader has; the shell's own
    // previous selection is the same answer on both transports (#2382 D2b).
    const previousJid = selected?.id ?? null;
    selected = unit;
    const readOnly = isReadOnlyRole(unitRoleFor(unit));
    const host = deps.host();
    reconcileQueueForSwitch({
      controller: deps.controller(),
      destination: unit.id,
      held: heldQueues,
      previousJid,
      roster: deps.client().currentUnits(),
    });
    const cachedBackpressure = deps.lickBackpressure.get(unit.id);
    deps
      .controller()
      ?.setLickBackpressure(
        cachedBackpressure?.count ?? 0,
        cachedBackpressure?.waitingMs ?? 0,
        unitSlugFor(unit)
      );
    // A cone gets its composer back (text and queue intact — the band is
    // hidden, never rebuilt); `applyThreadContext` re-locks it for a scoop.
    // Set BEFORE the snapshot is asked for, so the replay for the new
    // selection is the first thing rendered under the new mode.
    deps.controller()?.setReadOnly(readOnly);
    if (!readOnly) refs.inputCard.removeAttribute('disabled');
    // The thinking level is the one field the summary does not carry, so it is
    // read from the record at the leaf (#2382 D2a) — through the host, which
    // is where the float's records live if it has any. A follower has none
    // and the pill keeps its previous value.
    void applyThreadContext(refs, unit, deps.client().currentUnits(), host.getRecord?.bind(host), {
      skipModelPill: host.ownsModelPill === true,
    });
    // Selection IS the snapshot call on this protocol (#2382): it sets the
    // panel's selected jid and asks the kernel for the replay, which used to
    // be `setSelectedScoopJid` + `requestScoopMessages` here. The transcript
    // is painted by the subscription below rather than by awaiting this,
    // because the two would paint the SAME replay twice — and because the
    // adapter's no-answer fallback resolves with an empty transcript, which
    // must never be allowed to wipe the thread.
    // Snapshot BEFORE the subscription: the request this makes is the one the
    // subscription then waits on, so the unit is asked for exactly once.
    // Swallowed, as `requestScoopMessages` was: a selection that cannot reach
    // the kernel leaves the previous transcript up, and the next roster or
    // status event re-drives it. There is no logger in this factory.
    void deps
      .client()
      .snapshot(unit.id)
      .catch(() => undefined);
    deps.watchUnit(unit.id);
    // Ahead of the replay on purpose: the held-queue reconcile that runs when
    // it lands reads the turn state (see `#applyPendingQueueRestore`, #2354).
    // The roster answers it (`state === 'working'`) rather than the panel's
    // `isProcessing`, which is the same map projected — and the only one of
    // the two a follower has.
    deps.controller()?.setProcessing(
      deps
        .client()
        .currentUnits()
        .find((candidate) => candidate.id === unit.id)?.state === 'working'
    );
    // Boot default for the navbar eyes: until any message/input lands, the
    // first-selected scoop wears them (selection itself is not "activity").
    if (!refs.switcher.hasAttribute('attention')) {
      refs.switcher.setAttribute('attention', unit.id);
    }
    // The strip orders every cone first, then the SELECTED cone's scoops
    // (`orderForSwitcher`), so the descriptors are stale the moment selection
    // moves. Nothing else republishes them on a selection change — the next
    // roster/status event or the 15s stats poll would, which is long enough to
    // read as the strip ignoring the click.
    deps.wiring().refreshScoops?.();
    // Both panels show the cone that owns the selection (#2271) and neither
    // polls (#2409) — a selection change is not a change to their content.
    deps.workbench()?.refreshMemory();
    deps.workbench()?.refreshFiles();
    // Last: the float's own say over the chrome this just applied (a
    // follower's connection gate outranks a writable unit).
    host.onSelectionApplied?.();
  };

  return {
    clear: () => {
      selected = null;
    },
    getSelected: () => selected,
    /**
     * Park the selected cone's pile before something OTHER than a selection
     * replaces the thread — thawing a frozen chat is the one such surface.
     * It goes through the same per-cone hold, so re-selecting the cone hands
     * the cards back exactly as a return from a scoop does.
     */
    holdQueue: () => {
      const jid = selected?.id;
      if (!jid) return;
      holdQueuedPile({
        controller: deps.controller(),
        held: heldQueues,
        jid,
        roster: deps.client().currentUnits(),
      });
    },
    selectScoop,
  };
}

/**
 * Build the shell frame and the mutable wiring the kernel callbacks close
 * over — float-agnostic, and with no transport yet.
 *
 * Called by `mountWcShell` (#2382 D2b), which then asks the float for its
 * transport and wires the chat surface. A leader's `OffscreenClient` is
 * constructed FROM the wiring this returns, which is why the frame comes
 * first and the client second on every float.
 */
export function prepareWcShell(app: HTMLElement, floatLabel: string): WcShellBoot {
  const refs = buildWcShellFrame(app, {
    messages: [],
    scoops: [],
    floatLabel,
    placeholder: 'Ask sliccy, or describe a change…',
    // Live floats sync UI state with the URL: the thread owns `ctx`/`at`,
    // the shell owns `ws` — each component manages its own params.
    urlState: true,
  });

  let controller: WcChatController | null = null;
  let client: OffscreenClient | null = null;
  /** The transport under the chat wiring; installed by `attachWcChat`. */
  let chatHost: WcChatHost = DETACHED_CHAT_HOST;
  /**
   * The client the shell renders from. Defaults to this page's own
   * kernel-backed adapter so a leader boot (and a test) needs no ceremony; a
   * follower installs its remote one through {@link WcShellBoot.setChatTransport}.
   */
  let chatClient: WorkUnitClient | null = null;
  const clientOf = (): WorkUnitClient => chatClient ?? ensureWorkUnitClient(wiring);
  const lickBackpressure = new Map<string, LickBackpressureState>();
  let clientReady = false;
  let workbench: WorkbenchActivator | null = null;
  let restoringSessions = false;
  const readyListeners = new Set<() => void>();

  /** Re-points the transcript subscription; see {@link createUnitWatcher}. */
  const unitWatcher = createUnitWatcher(
    () => clientOf(),
    (messages, queuedIds) => {
      controller?.loadMessages(messages, queuedIds);
      // An empty replace during boot is the 5s unanswered-snapshot fallback,
      // not proof the cone has no history. Say so instead of leaving a blank
      // thread. A transcript that arrives replaces the notice with the rows.
      syncRestoringSessionNotice(refs.thread, messages.length === 0 && restoringSessions);
      chatHost.onSnapshotRendered?.(messages);
    }
  );
  const watchUnit = unitWatcher.watch;

  const selection = createSelection({
    client: clientOf,
    controller: () => controller,
    host: () => chatHost,
    lickBackpressure,
    refs,
    watchUnit,
    wiring: () => wiring,
    workbench: () => workbench,
  });
  const selectScoop = selection.selectScoop;

  const wiring: WcLiveWiring = {
    refs,
    statuses: new Map(),
    fills: new Map(),
    phases: new Map(),
    turns: new Map(),
    lickBackpressure,
    lastActivity: new Map(),
    // The thread component owns the `ctx` param — the host only routes it.
    pendingUrlContext:
      (refs.thread as HTMLElement & { urlContext?: string | null }).urlContext ?? null,
    getController: () => controller,
    getClient: () => client,
    getSelected: () => selection.getSelected(),
    selectScoop,
    notifyReady: () => {
      clientReady = true;
      for (const fn of readyListeners) fn();
    },
  };

  return {
    refs,
    wiring,
    setClient: (next) => {
      client = next;
    },
    setChatTransport: (nextClient, nextHost) => {
      chatClient = nextClient;
      chatHost = nextHost;
    },
    getChatHost: () => chatHost,
    selectScoop,
    getSelected: () => selection.getSelected(),
    clearSelection: () => selection.clear(),
    holdQueuedPile: () => selection.holdQueue(),
    watchUnit,
    getController: () => controller,
    setController: (next) => {
      controller = next;
    },
    setActivateSurface: (next) => {
      workbench = next;
      // Every tool panel already placed in the restored dock-tree (persisted
      // or default) needs its lazy mount fired retroactively — the activator
      // didn't exist yet when `wireDockTreePersistence` restored the tree.
      // Gate behind kernel ready: VFS RPCs (e.g. file tree load) need the
      // worker's VfsRpcHost to be attached, which only happens after host.ready.
      const placed = new Set(
        (refs.dockTree as unknown as { getSurfaceIds(): string[] }).getSurfaceIds()
      );
      for (const id of ['files', 'term', 'memory', 'monitor']) {
        if (!placed.has(id)) continue;
        if (clientReady) next.activate(id);
        else readyListeners.add(() => next.activate(id));
      }
    },
    onClientReady: (fn) => {
      readyListeners.add(fn);
      if (clientReady) fn();
    },
    setRestoringSessions: (restoring) => {
      restoringSessions = restoring;
      // Turning it on must not append the line under a transcript that
      // already arrived (a fast boot can replay before this is called).
      syncRestoringSessionNotice(refs.thread, restoring && threadColumnIsEmpty(refs.thread));
    },
  };
}

/**
 * Page-side VFS factory: the worker owns the (OPFS) filesystem — page reads
 * and writes route through its VfsRpcHost. Opening OPFS from the page would
 * fight the worker's exclusive sync-access handles. Lazy + memoized.
 */
function makeOpenVfs(client: OffscreenClient): () => Promise<WcPageVfs> {
  let vfsPromise: Promise<WcPageVfs> | null = null;
  return () => {
    vfsPromise ??= (async () => {
      const [{ createRemoteVfsClient }, { createRemoteWritableVfsClient }] = await Promise.all([
        import('../../kernel/remote-vfs-client.js'),
        import('../../kernel/writable-vfs-client.js'),
      ]);
      return {
        reader: createRemoteVfsClient({ transport: client.getTransport() }),
        writer: createRemoteWritableVfsClient({ transport: client.getTransport() }),
      };
    })();
    return vfsPromise;
  };
}

/**
 * Welcome flow: first-run detection posts the onboarding dip; the holder
 * gives the controller's dip-lick path its interceptor once wired. The
 * kernel must be ready first — the VFS probe is a worker RPC.
 */
function wireWcWelcome(
  boot: WcShellBoot,
  client: OffscreenClient,
  openVfs: () => Promise<WcPageVfs>,
  holder: WelcomeInterceptHolder,
  log: BootStageLogger
): void {
  boot.onClientReady(() => {
    if (holder.intercept) return;
    void import('./wc-onboarding.js')
      .then(({ wireWcOnboarding }) =>
        wireWcOnboarding({ client, getController: () => boot.getController(), openVfs, log })
      )
      .then((handle) => {
        holder.intercept = handle.interceptWelcomeLick;
      })
      .catch((err) => log.error('WC onboarding wiring failed', err));
  });
}

export interface AttachWcWorkbenchOptions {
  /** Standalone kernel-worker id; enables the sprinkle ops channel. */
  instanceId?: string;
  /** Standalone-only runtime bits enabling tray sync + panel RPC. */
  standalone?: {
    browser: BrowserAPI;
    realCdpTransport: CDPTransport;
    runtimeMode: UiRuntimeMode;
    floatKind: import('@slicc/webcomponents').FloatbarFloatKind;
  };
  /**
   * Page-side kernel-ready clock. The tray election pauses it while this
   * tab waits on the leader lock and restarts it when that wait ends.
   */
  kernelReadyDeadline?: {
    pause(): void;
    restart(): void;
  };
}

/**
 * Session-stats poller: the floatbar cost counter and the chip pupils'
 * context-fill, pulled from the worker every poll tick and after each
 * finished turn. Stats are decorative — a timeout keeps the last values.
 */
function wireWcStats(wiring: WcLiveWiring, client: OffscreenClient): () => void {
  const refresh = (): void => {
    void client.getSessionStats?.().then((stats) => {
      if (!stats) return;
      wiring.refs.floatbar.setAttribute('spent', stats.totalCost.toFixed(2));
      if (typeof stats.burnRate === 'number' && Number.isFinite(stats.burnRate)) {
        wiring.refs.floatbar.setAttribute('rate', stats.burnRate.toFixed(2));
      } else {
        wiring.refs.floatbar.removeAttribute('rate');
      }
      // Feed per-model and per-scoop breakdown to the floatbar overlay
      const fb = wiring.refs.floatbar as HTMLElement & {
        costModels?: unknown;
        costScoops?: unknown;
        budget?: unknown;
      };
      if (stats.models) fb.costModels = stats.models;
      if (stats.scoops) fb.costScoops = stats.scoops;
      // A provider on a rolling allowance headlines the WINDOW instead of the
      // rate; `spent` above stays set, demoted to the hover card and the tip.
      // The reset is formatted here, at the edge — a string computed in the
      // worker would be stale by the time the pill rendered it.
      fb.budget = stats.budget
        ? {
            percent: stats.budget.percent,
            status: stats.budget.status,
            window: stats.budget.window,
            resets: formatBudgetResets(stats.budget.resetsAt),
          }
        : null;
      wiring.fills.clear();
      for (const f of stats.fills) wiring.fills.set(f.jid, f.fill);
      // Through the ONE publisher, not a second projection of the same records:
      // the client already reads this `fills` map, and a direct assignment here
      // would drop everything the publisher adds on top of the roster — it wiped
      // the unread dots off every tab on each 15s tick.
      wiring.refreshScoops?.();
    });
  };
  setInterval(refresh, 15_000);
  return refresh;
}

/**
 * Browser · CDP dock item (standalone only): the full-screen tab switcher
 * with screenshot thumbnails — local tabs plus tray followers, whose
 * captures stream over the WebRTC-backed federated CDP channel.
 */
function wireWcBrowserOverlay(
  boot: WcShellBoot,
  options: AttachWcWorkbenchOptions,
  log: BootStageLogger
): void {
  const standalone = options.standalone;
  if (!standalone) return;
  void import('./wc-browser.js')
    .then(({ wireWcBrowser }) =>
      wireWcBrowser({ refs: boot.refs, browser: standalone.browser, log })
    )
    .catch((err) => log.error('WC browser overlay wiring failed', err));
}

/**
 * A record in the shape `switcherLabelFor` reads (#2382 D2a). The chip tips
 * still walk records — they are a leader-only hover affordance over
 * `getScoops()` — so the role is derived from the ownership edge here rather
 * than re-widening the shared helper back onto records.
 */
function labelSourceOf(scoop: Pick<RegisteredScoop, 'parentJid' | 'name' | 'assistantLabel'>): {
  role: 'primary' | 'child';
  name: string;
  assistantLabel: string;
} {
  return {
    assistantLabel: scoop.assistantLabel,
    name: scoop.name,
    role: isRootUnit(scoop) ? 'primary' : 'child',
  };
}

/**
 * Turn-finished hook: refresh the suggested placeholder + session stats,
 * then record the reply as the selected scoop's most-recent activity (the
 * navbar eyes and the hover-tooltip summary both key off it).
 */
function makeTurnFinishedHook(deps: {
  boot: WcShellBoot;
  triggerPlaceholder(): void;
  refreshStats(): void;
}): () => void {
  return () => {
    deps.triggerPlaceholder();
    const jid = deps.boot.getSelected()?.id;
    // The turn is over and the composer is ready: that scoop's avatar switches
    // from idle's lazy wander to eye contact with the composer (and, if it is
    // kept waiting, the drowse). Set BEFORE the stats refresh so the rebuilt
    // descriptors carry it.
    deps.boot.wiring.awaitingInput = jid ?? null;
    deps.boot.wiring.refreshScoops?.();
    deps.boot.wiring.notifyScoopStateChanged?.();
    deps.refreshStats();
    if (!jid) return;
    deps.boot.refs.switcher.setAttribute('attention', jid);
    const last = deps.boot
      .getController()
      ?.getMessages()
      .filter((m) => m.role === 'assistant')
      .at(-1);
    if (last) {
      deps.boot.wiring.lastActivity.set(
        jid,
        clipUtf16(String(last.content ?? ''), LAST_ACTIVITY_MAX)
      );
    }
  };
}

/**
 * Richer scoop/cone hover tooltips: pointing at a segment sets a one-line LLM
 * summary of that agent's most recent activity as the segment's native title.
 * Summaries generate lazily on hover (no calls for idle scoops), are cached
 * per activity snapshot, and the bare scoop label stands in while (or if)
 * the call doesn't land.
 */
export function wireWcChipTips(deps: {
  switcher: HTMLElement;
  getScoops(): RegisteredScoop[];
  lastActivity: ReadonlyMap<string, string>;
  /** Injectable label runner (tests). Defaults to `quickLabel`. */
  labelFn?: (opts: {
    prompt: string;
    system?: string;
    maxTokens?: number;
  }) => Promise<string | null>;
}): void {
  const tips = new Map<string, { activity: string; tip: string }>();
  const inFlight = new Set<string>();
  deps.switcher.addEventListener('pointerover', (event) => {
    const chip = (event.target as HTMLElement | null)?.closest?.<HTMLElement>(
      '.slicc-agent-tabs__segment'
    );
    if (!chip || !deps.switcher.contains(chip)) return;
    const jid = chip.dataset.k ?? '';
    const scoop = deps.getScoops().find((s) => s.jid === jid);
    if (!scoop) return;
    const activity = deps.lastActivity.get(jid) ?? '';
    const cached = tips.get(jid);
    if (cached && cached.activity === activity) {
      chip.title = cached.tip;
      return;
    }
    if (!chip.title) chip.title = switcherLabelFor(labelSourceOf(scoop));
    if (!activity || inFlight.has(jid)) return;
    inFlight.add(jid);
    void (async () => {
      try {
        const labelFn = deps.labelFn ?? (await import('../../providers/quick-llm.js')).quickLabel;
        const tip = await labelFn({
          system:
            'One line for a hover tooltip: at most 14 words, present tense, ' +
            'no quotes, no trailing period.',
          prompt:
            `Summarize what this agent has been doing.\n` +
            `Agent: ${isRootUnit(scoop) ? `${switcherLabelFor(labelSourceOf(scoop))} (a main agent)` : scoop.name}\n` +
            `Most recent activity:\n${activity}`,
          maxTokens: 40,
        });
        if (tip) {
          tips.set(jid, { activity, tip });
          chip.title = tip;
        }
      } finally {
        inFlight.delete(jid);
      }
    })();
  });
}

/**
 * Mount the worker-shell terminal into the workbench `term` surface.
 *
 * Gated on `boot.onClientReady`: a `terminal-open` sent before the worker's
 * `TerminalSessionHost` subscribes is dropped (same race as the freezer/stats
 * wiring — the bus has no listener yet). `onClientReady` fires immediately
 * when the kernel already reported ready, so this is free on late
 * activations. The client-side `open()` also retries defensively.
 */
/**
 * The one property this module hangs off `globalThis` — the mounted terminal
 * view, published for Playwright. Named rather than an untyped string-keyed
 * bag, mirroring `BrowserHolder` in `cdp/active-transport.ts`.
 */
interface TerminalViewHolder {
  __slicc_terminal_view?: RemoteTerminalView;
}

/**
 * Page-realm flag set only after `host.ready` / `kernel-worker-ready`, which
 * the worker posts AFTER VfsRpcHost attaches. The earlier `onReady` callback
 * (and therefore `onClientReady`) can fire mid-boot while VFS RPCs still
 * vanish into nobody. Playwright waits on this instead of mounting Term.
 */
interface KernelReadyHolder {
  __slicc_kernel_ready?: boolean;
}

async function mountWorkbenchTerminal(
  boot: WcShellBoot,
  client: OffscreenClient,
  container: HTMLElement,
  openWriter: () => Promise<WcPageVfs['writer']>
): Promise<void> {
  const { RemoteTerminalView } = await import('../../kernel/remote-terminal-view.js');
  const { fetchSecretEnvVars } = await import('../../core/secret-env.js');
  const env = await fetchSecretEnvVars();
  const view = new RemoteTerminalView({
    client,
    cwd: '/',
    env: Object.keys(env).length > 0 ? env : undefined,
  });
  await new Promise<void>((resolve) => boot.onClientReady(resolve));
  await view.mount(container);
  // E2E seam: publish the mounted view so Playwright can drive
  // `executeCommandInTerminal` directly (mirrors the chat panel's "run
  // in terminal" affordance and avoids terminal-DOM scraping). Same
  // unconditional-publish pattern as `__slicc_pm` / `__slicc_browser`.
  (globalThis as unknown as TerminalViewHolder).__slicc_terminal_view = view;
  window.addEventListener('beforeunload', () => view.dispose(), { once: true });
  if (new URLSearchParams(location.search).has('wterm-image-demo')) {
    // Exercise the real imgcat command and its worker → panel preview event
    // with a bundled PNG. The flag is only for the local graphics comparison.
    const response = await fetch('/logos/sliccy-color-10scoops-128x128.png');
    if (!response.ok) throw new Error(`wterm demo image: HTTP ${response.status}`);
    const png = new Uint8Array(await response.arrayBuffer());
    const writer = await openWriter();
    await writer.writeFile('/tmp/wterm-graphics-demo.png', png);
    const result = await view.executeCommandInTerminal('imgcat /tmp/wterm-graphics-demo.png');
    if (result.exitCode !== 0) throw new Error(`wterm demo image: ${result.stderr}`);
  }
}

/**
 * URL context routing. The thread owns the `ctx` param; the host resolves a
 * context id to app state: cone / scoop selection, or a freezer thaw. Covers
 * back/forward (the thread's `slicc-url-context` on popstate — it re-applies
 * its own scroll param) and the boot deep link to a frozen session.
 */
function wireWcUrlContext(
  boot: WcShellBoot,
  client: OffscreenClient,
  openFrozen: (slug: string) => Promise<void>
): void {
  const routeUrlContext = (ctx: string): void => {
    if (ctx.startsWith('freezer:')) {
      void openFrozen(ctx.slice('freezer:'.length));
      return;
    }
    const unit = unitForContext(ensureWorkUnitClient(boot.wiring).currentUnits(), ctx);
    if (unit && unit.id !== boot.getSelected()?.id) boot.selectScoop(unit);
  };
  boot.refs.thread.addEventListener('slicc-url-context', (event) => {
    const ctx = (event as CustomEvent<{ context?: string }>).detail?.context;
    if (ctx) routeUrlContext(ctx);
  });
  // Boot deep-link to a frozen session: scoop targets route through the
  // callbacks' ensureSelection, but a thaw needs the worker's VFS — wait
  // for kernel-ready. (`onClientReady` fires repeatedly; route only once.)
  const pendingFrozen = boot.wiring.pendingUrlContext;
  if (pendingFrozen?.startsWith('freezer:')) {
    boot.onClientReady(() => {
      if (boot.wiring.pendingUrlContext !== pendingFrozen) return;
      boot.wiring.pendingUrlContext = null;
      routeUrlContext(pendingFrozen);
    });
  }
}

/**
 * Leader-tab permission surface: the in-tab `<slicc-permissions>` host
 * routes camera / mic / USB / HID / serial / FS pickers through ONE
 * gesture-gated surface and accepts folder drops as writable mounts
 * (Wave 1 Spike A). Cherry follower iframes skip the mount — Spike A
 * confirmed cross-origin iframes can't hold writable FS handles.
 *
 * The mounted handle is published via the page-realm accessor
 * (`getLeaderPermissionsSurface`) in `wc-permissions-registry.ts` so
 * other page-side callers (panel-RPC `permission-request` handler,
 * terminal `<cmd> request` gestures, composer mic / PTT, the cone-driven
 * approval card) can reach the same surface without an ad-hoc DOM query.
 *
 * Extension mode (detected via `chrome.runtime.id`) injects popup-backed
 * providers from `wc-permissions-providers.ts` so the surface keeps a
 * single gesture entry point across runtimes — the side panel can't host
 * `showDirectoryPicker` / `navigator.{usb,hid,serial}.request*` directly,
 * so the popup window owns the picker click and the page re-acquires the
 * granted device before handing it back to the surface.
 */
function wireWcPermissionsSurface(
  boot: WcShellBoot,
  client: OffscreenClient,
  options: AttachWcWorkbenchOptions,
  log: BootStageLogger
): void {
  void import('./wc-permissions.js')
    .then(async ({ installLeaderPermissionsSurface, installMountPendingConsumer }) => {
      const runtimeMode = options.standalone?.runtimeMode ?? 'standalone';
      const { buildLeaderPermissionProviders, isExtensionRuntime } = await import(
        './wc-permissions-providers.js'
      );
      const providers = await buildLeaderPermissionProviders(
        isExtensionRuntime() || runtimeMode === 'extension' || runtimeMode === 'extension-detached'
      );
      installLeaderPermissionsSurface({ runtimeMode, providers });
      // Spike A back-half: a dropped folder dispatches `slicc-mount-pending`;
      // this consumer adopts the stashed handle and mounts it under /mnt via
      // the worker's existing local-mount fast path. The runner opens a single
      // hidden worker shell session lazily on the first drop (gated on
      // kernel-ready so the fire-once `terminal-open` isn't dropped).
      installMountPendingConsumer({ runShell: makeDropMountRunner(boot, client) });
    })
    .catch((err) => log.warn('WC permissions surface wiring failed', err));

  // The secret-entry surface rides the same boot stage for the same reason: it
  // is the leader's one gesture-and-trust entry point for a credential, and the
  // `request_secret` tool reaches it (directly in this realm, over the
  // `secret-request` panel-RPC op from the kernel worker) through the registry
  // this installs. A cherry follower installs nothing — no local secret store.
  if ((options.standalone?.runtimeMode ?? 'standalone') !== 'cherry') {
    void import('./wc-secret-request.js')
      .then(({ installSecretRequestSurface }) => installSecretRequestSurface())
      .catch((err) => log.warn('WC secret request surface wiring failed', err));
  }
}

/**
 * Build the `runShell` the mount-pending consumer uses to drive the worker
 * `mount` command. Lazily opens ONE `TerminalSessionClient` on the first drop
 * (waiting for kernel-ready first — same race the workbench terminal guards)
 * and reuses it for every subsequent command.
 */
function makeDropMountRunner(
  boot: WcShellBoot,
  client: OffscreenClient
): (command: string) => Promise<{ stdout: string; stderr: string; exitCode: number }> {
  let opening: Promise<
    import('../../kernel/terminal-session-client.js').TerminalSessionClient
  > | null = null;
  const getSession = (): Promise<
    import('../../kernel/terminal-session-client.js').TerminalSessionClient
  > => {
    if (!opening) {
      opening = (async () => {
        await new Promise<void>((resolve) => boot.onClientReady(resolve));
        const { TerminalSessionClient } = await import('../../kernel/terminal-session-client.js');
        const session = new TerminalSessionClient({ client, sid: `mount-drop-${Date.now()}` });
        await session.open({ cwd: '/workspace' });
        return session;
      })().catch((err) => {
        // Reset so a later drop can retry instead of inheriting a poisoned
        // open promise (e.g. a one-off kernel-open timeout).
        opening = null;
        throw err;
      });
    }
    return opening;
  };
  return async (command) => (await getSession()).exec(command);
}

/**
 * localStorage key for the persisted dock-tree layout (the GUI drag-drop dock
 * editor, `tree: true` presets — see `layout-spec.ts`). `default` stands in
 * for a future multi-profile scheme; today every float has exactly one
 * implicit profile (this browser/extension origin already scopes storage).
 */
export const DOCK_TREE_STORAGE_KEY = 'slicc-dock-tree:default';

/**
 * The boot-time fallback tree when nothing is persisted yet: a 5-zone tree
 * seating the reserved, non-closable `chat` leaf in `left` — the exact shape
 * of the `focus` preset (see `layout-spec.ts`), which has chat and nothing
 * else. Tool panels (files/terminal/memory/monitor) start closed, exactly
 * like any sprinkle, and are placed into `right` the first time their dock
 * icon is clicked (see `DEFAULT_TOOL_ZONE` in `wc-sprinkles.ts`). Kept as an
 * independent literal here rather than a static import so this module's
 * bundle doesn't pull in `wc-sprinkles.js`/`layout-spec.js` eagerly — the
 * `'chat'` surface id is likewise the literal `CHAT_SURFACE_ID` value, not an
 * import, for the same reason.
 *
 * Once a user drags chat elsewhere, `dock-tree-change` persists that tree and
 * THIS default is never consulted again for that profile — restoring a
 * persisted tree with `chat` in a different zone is handled entirely by
 * `setTree` below.
 */
export const DEFAULT_DOCK_TREE_ON_BOOT = {
  zones: {
    top: null,
    left: { type: 'leaf', surfaceId: 'chat' },
    middle: null,
    right: null,
    bottom: null,
  },
  rowFr: { top: 1, center: 1, bottom: 1 },
  colFr: { left: 3, middle: 1, right: 1 },
};

/**
 * Persist the dock-tree's layout per profile: `dock-tree-change` (drag-drop /
 * `placeSurface` / `removeSurface` mutations) and `dock-tree-resize` (divider
 * drags) both carry the full serialized tree in `detail.tree` — write it
 * straight to `localStorage` (best-effort, try/catch; persistence is a
 * convenience, never load-bearing for the tree to render). On attach, restore
 * whatever was last persisted, or fall back to `DEFAULT_DOCK_TREE_ON_BOOT`.
 * `setTree` does not itself emit a change event, so this restore can never
 * loop back into a persist write. Runs for BOTH floats (standalone and
 * extension) via `attachWcWorkbench` — dual-mode by construction.
 */
/** Open the Export for SLICC 7 dialog (Settings entry, banner). */
function openProfileExportDialog(log: Pick<BootStageLogger, 'error'>): void {
  import('./wc-profile-export.js')
    .then(({ showProfileExportDialog }) => showProfileExportDialog())
    .catch((err) => log.error('Export for SLICC 7 dialog failed', err));
}

/**
 * Show the SLICC 7 banner between the nav and the shell while the
 * `seven-banner` flag is on (the default), and follow central flag refreshes: an operator
 * turning it on or off reaches tabs that are already open. Lazy; never blocks
 * boot. Returns the unsubscribe.
 */
export function mountSevenBannerInShell(
  log: Pick<BootStageLogger, 'error'>,
  float: FeatureFlagFloat = getFeatureFlagFloat()
): () => void {
  let banner: typeof import('./wc-seven-banner.js') | undefined;
  // The gate card is the stronger form of the same invitation; one at a time.
  const wanted = (): boolean => isFeatureEnabled('seven-banner') && !isSevenRequired(float);
  const sync = (): void => {
    if (!wanted()) {
      if (banner) document.getElementById(banner.SEVEN_BANNER_ID)?.remove();
      return;
    }
    import('./wc-seven-banner.js')
      .then((mod) => {
        banner = mod;
        const appCol = document.querySelector<HTMLElement>('.wcui-appcol');
        if (!appCol || !wanted()) return;
        mod.mountSevenBanner(document, appCol, appCol.querySelector(':scope > slicc-shell'), {
          onExport: () => openProfileExportDialog(log),
          origin: location.origin,
        });
      })
      .catch((err) => log.error('SLICC 7 banner failed', err));
  };
  sync();
  return onCentralFlagValuesUpdated(sync);
}

/**
 * Turn the composer into the *Upgrade to SLICC 7* card while `seven-required`
 * is closed for `float` (W1 item 2), and put it back when it opens: follows
 * central flag refreshes like the banner, so an operator's switch reaches
 * open tabs. A local `flags set seven-required` shows here after a reload
 * (the kernel follows it at once). Lazy; never blocks boot. Returns the
 * unsubscribe.
 */
export function mountSevenGateInShell(
  composer: HTMLElement,
  log: Pick<BootStageLogger, 'error'>,
  float: FeatureFlagFloat = getFeatureFlagFloat()
): () => void {
  let gate: typeof import('./wc-seven-gate.js') | undefined;
  const sync = (): void => {
    if (!isSevenRequired(float)) {
      gate?.unmountSevenGate(document, composer);
      return;
    }
    import('./wc-seven-gate.js')
      .then((mod) => {
        gate = mod;
        if (!isSevenRequired(float)) return;
        mod.mountSevenGate(document, composer, {
          origin: location.origin,
          onExport: () => openProfileExportDialog(log),
        });
      })
      .catch((err) => log.error('SLICC 7 gate failed', err));
  };
  sync();
  return onCentralFlagValuesUpdated(sync);
}

export function wireDockTreePersistence(refs: WcShellRefs, log: BootStageLogger): void {
  const dockTreeEl = refs.dockTree as unknown as HTMLElement;
  const dockTree = refs.dockTree as unknown as { setTree(spec: unknown): void };
  const persist = (tree: unknown): void => {
    try {
      localStorage.setItem(DOCK_TREE_STORAGE_KEY, JSON.stringify(tree));
    } catch {
      /* best-effort — persistence is a convenience, not load-bearing */
    }
  };
  dockTreeEl.addEventListener('dock-tree-change', (event) => {
    persist((event as CustomEvent<{ tree?: unknown }>).detail?.tree);
  });
  dockTreeEl.addEventListener('dock-tree-resize', (event) => {
    persist((event as CustomEvent<{ tree?: unknown }>).detail?.tree);
  });
  try {
    const raw = localStorage.getItem(DOCK_TREE_STORAGE_KEY);
    dockTree.setTree(raw ? JSON.parse(raw) : DEFAULT_DOCK_TREE_ON_BOOT);
  } catch (err) {
    log.warn('WC dock-tree restore failed — seeding the default layout', err);
    dockTree.setTree(DEFAULT_DOCK_TREE_ON_BOOT);
  }
}

export function makeSprinkleAttachImage(
  composer: {
    getAttachStage(): import('./wc-attach.js').WcAttachmentStage | null;
  },
  log: BootStageLogger
): (base64: string, name?: string, mimeType?: string) => void {
  return (base64, name, mimeType) => {
    const stage = composer.getAttachStage();
    if (!stage) {
      log.warn('sprinkle attachImage dropped: composer stage not ready yet');
      return;
    }
    const dataUrlMatch = base64.match(/^data:(image\/[^;]+);base64,([A-Za-z0-9+/=]+)$/);
    const rawBase64 = dataUrlMatch ? dataUrlMatch[2] : base64;
    const mime = dataUrlMatch ? dataUrlMatch[1] : (mimeType ?? 'image/png');
    const ext = mime.split('/')[1]?.replace('jpeg', 'jpg').replace('svg+xml', 'svg') ?? 'png';
    const fileName = name ?? `annotation-${Date.now()}.${ext}`;
    stage.add({
      id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      name: fileName,
      mimeType: mime,
      size: Math.floor((rawBase64.length * 3) / 4),
      kind: 'image',
      data: rawBase64,
    });
  };
}

/**
 * The LEADER-ONLY half of the shell (#2382 PR D2b): everything that needs a
 * kernel behind it.
 *
 * VFS and the workbench panels (files, terminal, memory, monitor), sprinkles
 * and the tray, permissions, the freezer rail and cone actions, transcript
 * export, session stats, the nav menu, speech. A follower runs none of it —
 * it has no kernel — which is why the split is here and not at a flag.
 *
 * The chat surface it sits under (`attachWcChat`) is already wired by
 * `mountWcShell` and reaches this side through the `chat` handle.
 */
// biome-ignore lint/complexity/noExcessiveLinesPerFunction: boot wiring is sequential; focused concerns live in neighboring factories
export function attachWcWorkbench(
  boot: WcShellBoot,
  client: OffscreenClient,
  chat: WcChatAttachment,
  host: LeaderChatHost,
  log: BootStageLogger,
  options: AttachWcWorkbenchOptions = {}
): (() => void) | undefined {
  // Apply persisted timestamp visibility preference (both standalone + extension).
  void import('../timestamp-preference.js')
    .then(({ initTimestampPreference }) => initTimestampPreference())
    .catch(() => undefined);
  const { refs } = boot;
  boot.setClient(client);
  // Page theming: the user's custom theme and the sprinkle theme broadcast.
  // A leader owns its page, so it applies both; a follower's page belongs to
  // its host (Cherry pushes a theme of its own), which is why this is here
  // and not in the chat wiring both of them run.
  void import('../theme.js')
    .then(({ watchSprinkleThemeBroadcast }) => watchSprinkleThemeBroadcast())
    .catch(() => undefined);
  void import('../theme-engine.js')
    .then(({ applyThemeOverrides }) => applyThemeOverrides())
    .catch(() => undefined);
  // Panel system: re-parents the shell's chrome into `<slicc-layout>` panels.
  // Gated by the `panel-layouts` feature flag (off by default) rather than a URL
  // param, so there is ONE source of truth — a query flag would let a bookmarked
  // URL contradict the user's own setting with nothing in the UI explaining why.
  // Resolved once at boot: the flag mechanism has no live refresh, and switching
  // layout engines mid-session would strand the panels already mounted.
  //
  // Read BEFORE `wireDockTreePersistence` so the dock-tree it would restore into
  // is already superseded when panels are on.
  const panelsRequested = isFeatureEnabled('panel-layouts');
  refs.dockTree.tilesMovable = panelsRequested;
  if (!panelsRequested) {
    // GUI drag-drop dock-tree layout editor: restore any persisted tree (or
    // seed the default) and wire future mutations back to storage. Runs
    // regardless of the currently-active layout — the dock-tree element is
    // always mounted (hidden until a `tree: true` layout activates it).
    wireDockTreePersistence(refs, log);
  }
  // Turn-finished hooks: the suggested composer placeholder (assigned by
  // wireWcComposer once its module loads) + a stats refresh.
  let refreshPlaceholder: (() => void) | null = null;
  const refreshStats = wireWcStats(boot.wiring, client);
  const triggerPlaceholder = (): void => refreshPlaceholder?.();
  // The welcome flow's interceptor holder lives on the host, so the shared
  // dip wiring can consult it without knowing this float exists.
  const welcomeHolder = host.welcome ?? { intercept: null };
  // The kernel-backed client protocol the shell owns (built in
  // `prepareWcShell`, decorated by `createWcLiveCallbacks`), and the leader's
  // half of the seam under the shared chat wiring (#2382 D2b).
  const workUnits = ensureWorkUnitClient(boot.wiring);
  const { agentHandle } = chat;
  boot.onClientReady(refreshStats);

  const openVfs = makeOpenVfs(client);
  const openReader = async (): Promise<WcPageVfs['reader']> => (await openVfs()).reader;

  if (
    options.standalone?.runtimeMode !== 'cherry' &&
    options.standalone?.runtimeMode !== 'hosted-leader'
  ) {
    wireWcWelcome(boot, client, openVfs, welcomeHolder, log);
  } else {
    // No onboarding in these floats, but the gelatiere stream still renders
    // its cards there — and their licks must settle page-side exactly like
    // the onboarding interceptor would have (dismiss consumed, install/try
    // stamped and forwarded). Without this, a hosted-leader click leaves the
    // card open and a dismiss needlessly wakes the cone.
    welcomeHolder.intercept = makeGelatiereCardFallback({
      openVfs: async () => (await openVfs()).writer,
      log,
    });
  }

  const composer = wireWcComposer({
    boot,
    client,
    setRefreshPlaceholder: (fn) => {
      refreshPlaceholder = fn;
    },
    triggerPlaceholder,
    openReader,
    openWriter: async () => (await openVfs()).writer,
    log,
  });
  // The add-menu's stage lands a beat later (its module is lazy); the shared
  // submit reads it through the host, so a send before then simply carries no
  // attachments — exactly as it did when the composer owned the listener.
  host.setAttachmentSource(() => composer.getAttachStage()?.take());
  host.setTurnIdleHook(makeTurnFinishedHook({ boot, triggerPlaceholder, refreshStats }));

  wireWcChipTips({
    switcher: refs.switcher,
    getScoops: () => client.getScoops(),
    lastActivity: boot.wiring.lastActivity,
  });
  wireWcBrowserOverlay(boot, options, log);
  void import('./wc-computers.js')
    .then(({ installWcComputers }) => installWcComputers({ openFs: openReader, log }))
    .catch((err) => log.error('WC computers wiring failed', err));
  wireWcPermissionsSurface(boot, client, options, log);
  // Workbench: VFS file tree + worker-shell terminal, both lazy on first
  // surface activation from the dock or tab bar. `workbenchActivator` is
  // captured here (not just handed to `boot`) so the sprinkle wiring below
  // can also call `deactivate` when a tool panel's leaf closes.
  const workbenchActivator = createWorkbenchActivator({
    fileTree: refs.fileTree,
    termSurface: refs.termSurface,
    memoryHost: refs.memoryHost,
    monitor: refs.monitor,
    openFs: openReader,
    openWriter: async () => (await openVfs()).writer,
    onKernelReady: (fn) => boot.onClientReady(fn),
    getMonitorDeps: () => createWcMonitorDeps({ client, openReader, storage: window.localStorage }),
    // The workbench shows the files and memory of the cone that owns the
    // current selection — the primary's `/workspace` until an extra cone is
    // selected (#2271).
    getWorkspace: () =>
      workspaceForSelection({
        client,
        clearSelection: boot.clearSelection,
        selectedId: boot.getSelected()?.id,
      }),
    mountTerminal: (container) =>
      mountWorkbenchTerminal(boot, client, container, async () => (await openVfs()).writer),
    insertReference: (path: string) => {
      const card = refs.inputCard as HTMLElement & { value: string; focus(): void };
      const current = card.value.trim();
      card.value = current ? `${current} @${path}` : `@${path}`;
      card.focus();
    },
    log,
  });
  boot.setActivateSurface(workbenchActivator);

  // wterm 0.5.1+: first Ghostty WASM compile freezes the main thread for
  // seconds. Warm it after kernel-ready so the first Term mount (often via
  // e2e `execInTerminal`) reuses the compiled module instead of racing tray
  // heartbeats. Delay past tray creation; failure is non-fatal.
  boot.onClientReady(() => {
    window.setTimeout(() => {
      void import('@slicc/webcomponents/workbench/warm-wterm')
        .then(({ warmWterm }) => warmWterm())
        .catch((err) => log.warn('wterm WASM warm-up failed', err));
    }, 2500);
  });

  // Panelize when `panel-layouts` is on (see the flag read above).
  //
  // Placed after `workbenchActivator` exists because panelization takes over the
  // dock rail's clicks (the dock-tree it used to drive is gone), and opening a
  // tool panel must still start its poller / lazy-mount — otherwise the terminal
  // opens with no session, which is exactly what happened before this was wired.
  // The VFS arrives later via `attachFs` (see the `openVfs()` block below).
  if (panelsRequested) {
    void import('./panelize-shell.js')
      .then(({ panelizeShell }) =>
        panelizeShell(refs, undefined, undefined, {
          onToolPanelActivate: (id) => workbenchActivator.activate(id),
          onToolPanelDeactivate: (id) => workbenchActivator.deactivate(id),
        })
      )
      .catch((err) => log.error('panelize failed — keeping the classic shell', err));
  }

  // File mentions: agents name files constantly ("I rewrote bb.jsh"), and those
  // names are the most clickable thing in a transcript. Each one is verified
  // against the VFS before it becomes a link, so a mention that does not
  // resolve stays ordinary text.
  //
  // Wired AFTER panelization on purpose. Linking is decoration on text the user
  // is already reading, whereas the block above starts the tool panels' pollers
  // and lazy mounts — including the terminal's. Ordering it last means it can
  // neither delay that work nor, if it throws, prevent it.
  wireFileMentions({ thread: refs.thread, openFs: openReader, log });
  // Lets a bare `#123` fall back to the git remote of the checkout the turn
  // was working in (the previews themselves are wired in `buildWcShellFrame`).
  attachMentionPreviewFs(refs.thread, openReader);

  // Floatbar click toggles the monitor panel.
  refs.floatbar.addEventListener('click', () => {
    const dock = refs.dock as HTMLElement & {
      active: string | null;
      selectItem(id: string): void;
      collapse(): void;
    };
    if (dock.active === 'monitor') dock.collapse();
    else dock.selectItem('monitor');
  });

  // Freezer rail: frozen cone sessions thaw read-only into the thread;
  // selecting any scoop chip returns to the live conversation.
  const freezerRail = wireFreezerRail({
    refs,
    openVfs,
    client,
    getUnits: () => workUnits.currentUnits(),
    getController: () => boot.getController(),
    getSelected: () => boot.getSelected(),
    selectScoop: boot.selectScoop,
    clearSelection: boot.clearSelection,
    holdQueuedPile: boot.holdQueuedPile,
    log,
  });
  const { refreshFreezer, openFrozen, getViewedFrozenSessionId } = freezerRail;
  // The boot-time refresh races the worker's VfsRpcHost installation (a lost
  // request hangs silently) — re-run once the kernel reports ready.
  refreshFreezer();
  boot.onClientReady(refreshFreezer);

  // Cone actions of the rail's action row: new cone / drop cone (#1666,
  // #2272). Graduated in #2280: on for every float that reaches this shell.
  // The `multiple-cones` flag is no longer user-facing — it survives as the
  // Cherry carve-out (`floatDefaults`) and the central kill switch, and when
  // it resolves off the row never learns a cone count and shows neither
  // action. Re-synced from the roster whenever the switcher chips refresh.
  if (isFeatureEnabled('multiple-cones')) {
    const coneActions = wireConeActions({
      freezer: refs.freezer,
      client,
      getSelected: () => boot.getSelected(),
      getUnits: () => workUnits.currentUnits(),
      selectScoop: boot.selectScoop,
      freezeCone: freezerRail.freezeCone,
      log,
    });
    boot.wiring.refreshConeActions = coneActions.refresh;
    boot.onClientReady(coneActions.refresh);
  }

  wireWcUrlContext(boot, client, openFrozen);

  // The user's keymap (`/etc/slicc/keys.json`), applied over the shipped
  // defaults the shell already wired synchronously. Deliberately off the boot
  // critical path: a VFS read from boot starves the terminal's lazy mount, and
  // a keymap that lands a beat late costs nothing. Gated on kernel-ready
  // because an RPC sent before the worker's VfsRpcHost attaches is LOST — and
  // a lost read used to look exactly like "no config yet".
  boot.onClientReady(() => {
    void openVfs()
      .then(async ({ reader, writer }) => {
        const { loadShortcutConfig } = await import('./wc-shortcut-config.js');
        await loadShortcutConfig({
          reader,
          writer,
          apply: ({ keymap, trigger }) => {
            refs.shortcuts.setKeymap(keymap);
            refs.shortcuts.setTrigger(trigger);
          },
        });
      })
      .catch((err) => log.warn('WC shortcut config load failed', err));
  });

  // Page-side preview-vfs fallback responder (the worker's responder is
  // canonical; this covers pre-boot requests). Mount recovery is the
  // worker's job — its kernel host replays the mount table itself.
  void openVfs()
    .then(async ({ reader }) => {
      const { installPreviewVfsResponder } = await import('../preview-vfs-responder.js');
      installPreviewVfsResponder({
        channel: new BroadcastChannel('preview-vfs'),
        getReader: () => reader,
        logger: log,
      });
    })
    .catch((err) => log.warn('WC page-VFS support wiring failed', err));

  // Sprinkles (the legacy SprinkleManager over the WC workbench chrome),
  // then tray sync on top — the leader broadcasts sprinkle state.
  void openVfs()
    .then(async ({ reader, writer }) => {
      const { createRemoteSprinkleVfs } = await import('../../kernel/remote-sprinkle-vfs.js');
      // Resolved before `wireWcSprinkles` so its sprinkle-hosting hooks can be
      // wired at construction: a panelized shell must host sprinkle surfaces
      // itself (see `hostSprinkleSurface`).
      const panelizedForSprinkles = (await import('./panelize-shell.js')).getPanelizedShell();
      const { wireWcSprinkles } = await import('./wc-sprinkles.js');
      const sprinkles = await wireWcSprinkles({
        refs,
        client,
        getUnits: () => workUnits.currentUnits(),
        getSelected: () => boot.getSelected(),
        selectScoop: (unit) => boot.selectScoop(unit),
        // The panel-hosted gelatiere stream (`suggestions` under Memory v2)
        // must settle its card clicks page-side like the inline dip does.
        interceptWelcomeLick: (event) => welcomeHolder.intercept?.(event) ?? false,
        fs: createRemoteSprinkleVfs({ reader, writer }),
        instanceId: options.instanceId,
        onAttachImage: makeSprinkleAttachImage(composer, log),
        onToolPanelActivate: (id) => workbenchActivator.activate(id),
        onToolPanelDeactivate: (id) => workbenchActivator.deactivate(id),
        // Panelized shells host sprinkle surfaces themselves: the dock-tree
        // `WcSprinkleZone` would otherwise append to is gone, so a new sprinkle
        // would be created detached and never render.
        hostSprinkleSurface: panelizedForSprinkles
          ? (surfaceId, surface) => panelizedForSprinkles.hostSprinkleSurface(surfaceId, surface)
          : undefined,
        removeSprinkleSurface: panelizedForSprinkles
          ? (surfaceId) => panelizedForSprinkles.removeSprinkleSurface(surfaceId)
          : undefined,
        log,
      });
      // The wire-up-time discovery/restore races the worker's VfsRpcHost
      // installation (a lost RPC fails 30s late) — re-run on kernel-ready,
      // same recovery the freezer rail uses. resync() is idempotent.
      boot.onClientReady(() => void sprinkles.resync());
      // Register the page-side layout applier so the kernel worker's
      // `layout` command (via the `layout-apply` panel-RPC op) can reach
      // `applyLayout`. This shared boot path covers BOTH floats — standalone
      // (wc-live's own boot) and extension (`wc-extension.ts` reuses
      // `attachWcWorkbench`).
      const { getPanelizedShell } = await import('./panelize-shell.js');
      const panelized = getPanelizedShell();
      if (panelized) {
        // Panels are running: hand it the VFS so the document verbs
        // (`load`/`save`/`docs`) and the add-panel menu's saved-layout list work,
        // and register agent-authored panels now that a filesystem exists.
        // Crucially, do NOT install the dock-tree applier below — it would
        // overwrite the panel applier `panelizeShell` already registered and
        // silently route every `layout` command to the wrong engine.
        const sprinkleFs = createRemoteSprinkleVfs({ reader, writer });
        panelized.attachFs(sprinkleFs);
        const { registerAgentPanels } = await import('./agent-panels.js');
        await registerAgentPanels(sprinkleFs).catch((err) =>
          log.warn('agent panel discovery failed', err)
        );
      } else {
        const { setLayoutApplier } = await import('./layout-apply-registry.js');
        const { applyLayout } = await import('./apply-layout.js');
        setLayoutApplier((msg) => applyLayout(sprinkles.zone, msg));
      }
      if (options.standalone && options.instanceId) {
        const { wireWcTray } = await import('./wc-tray.js');
        const zoneCallbacks = sprinkles.zone.callbacks();
        const tray = await wireWcTray({
          refs,
          client,
          browser: options.standalone.browser,
          realCdpTransport: options.standalone.realCdpTransport,
          instanceId: options.instanceId,
          runtimeMode: options.standalone.runtimeMode,
          sprinkleManager: sprinkles.manager,
          addSprinkle: (name, title, element) => zoneCallbacks.addSprinkle(name, title, element),
          removeSprinkle: (name) => zoneCallbacks.removeSprinkle(name),
          getController: () => boot.getController(),
          getSelectedJid: () => boot.getSelected()?.id ?? 'cone',
          agentHandle,
          workUnits,
          restoreLocalChrome: () => {
            boot.wiring.refreshScoops?.();
            const selected = boot.getSelected();
            if (selected)
              void applyThreadContext(refs, selected, workUnits.currentUnits(), (id) =>
                client.getScoop(id)
              );
          },
          openFs: openReader,
          openWriter: async () => (await openVfs()).writer,
          window,
          log,
          kernelReadyDeadline: options.kernelReadyDeadline,
        });
        boot.wiring.notifyScoopStateChanged = () => tray.scheduleScoopsListBroadcast();
        boot.wiring.notifyUnitStatus = (jid, status) =>
          tray.broadcastUnitStatus(jid, status === 'processing' ? 'processing' : 'ready');
      }
    })
    .catch((err) => log.error('WC sprinkle/tray wiring failed', err));

  // Register the page-side transcript export service so commands on the page
  // can call getTranscriptExportService() without hitting session-not-found.
  // Teardown is identity-safe: a later re-registration won't be evicted.
  {
    const sessions = new CanonicalSessionReader(new WorkUnitConversationStore());
    const pageServiceDeps: ExportServiceDeps = {
      collection: {
        listScoops: () => client.getScoops(),
        isProcessing: (jid) => client.isProcessing(jid),
        // Live agent messages are worker-side; fall back to persisted sessions.
        getAgentMessages: () => null,
        // Both derived from the canonical conversation records (#2365).
        loadPersistedSessions: () => sessions.loadAgentSessions(),
        loadUiChatSessions: () => sessions.loadChatSessions(),
        wait: (ms) => new Promise((res) => setTimeout(res, ms)),
      },
      knownSecrets: getStrictKnownSecretRedactor(),
      snapshotStore: {
        read: async (sessionId) => {
          const { reader } = await openVfs();
          return readSnapshot(reader, sessionId);
        },
        write: async (sessionId, snapshot, signal) => {
          const { writer } = await openVfs();
          return writeSnapshot(writer, sessionId, snapshot, signal);
        },
        discardIfUnindexed: async (sessionId) => {
          const { writer } = await openVfs();
          return discardSnapshotIfUnindexed(writer, sessionId);
        },
      },
      vfs: {
        readFile: async (path, opts) => (await openVfs()).reader.readFile(path, opts),
        readDir: async (path) => (await openVfs()).reader.readDir(path),
        stat: async (path) => (await openVfs()).reader.stat(path),
      },
      getActiveSessionInfo: () => {
        const cone = defaultRootOf(ensureWorkUnitClient(boot.wiring).currentUnits());
        return { id: cone?.id ?? `session-${Date.now()}`, title: cone?.name ?? 'Active Session' };
      },
      version: __SLICC_VERSION__,
    };
    const pageService = new DefaultTranscriptExportService(pageServiceDeps);
    const teardown = registerTranscriptExportService(pageService);
    // Clean up on page unload so a re-mount doesn't leave a stale registration.
    window.addEventListener('unload', teardown, { once: true });
    // Export for SLICC 7 (Settings, banner, `export-profile`) runs here: only
    // the leader page sees every store a profile lives in.
    const profileTeardown = registerProfileExportDeps(() =>
      createPageProfileExportDeps({
        serviceDeps: pageServiceDeps,
        listUnits: () => client.getScoops(),
        version: __SLICC_VERSION__,
      })
    );
    const runnerTeardown = registerProfileExportRunner(async (opts) => {
      const { runProfileExportHeadless } = await import('./wc-profile-export.js');
      return runProfileExportHeadless(opts);
    });
    window.addEventListener('unload', profileTeardown, { once: true });
    window.addEventListener('unload', runnerTeardown, { once: true });
    const gateFloat = options.standalone?.runtimeMode ?? getFeatureFlagFloat();
    window.addEventListener('unload', mountSevenGateInShell(refs.composer, log, gateFloat), {
      once: true,
    });
    window.addEventListener('unload', mountSevenBannerInShell(log, gateFloat), { once: true });
  }

  // Nav: model picker + avatar menu (settings dialog, legacy-UI escape hatch).
  // Duplicate-click guard: only one export may be in-flight at a time.
  // Defense-in-depth guard: wc-nav also tracks in-flight state, but this
  // ensures no concurrent export even if the nav guard is bypassed.
  let exportInFlight = false;
  const onExportTranscript = (): Promise<void> => {
    if (exportInFlight) return Promise.resolve();
    exportInFlight = true;
    return (async () => {
      try {
        const [{ getTranscriptExportService }, { transcriptZipToBlob, downloadTranscriptBlob }] =
          await Promise.all([
            import('../../transcript/export-provider.js'),
            import('./wc-transcript-export.js'),
          ]);
        const frozenSelectorId = getViewedFrozenSessionId();
        const selector =
          frozenSelectorId != null
            ? { kind: 'frozen' as const, sessionId: frozenSelectorId }
            : { kind: 'active' as const };
        const service = getTranscriptExportService();
        const result = await service.export(selector, {});
        const { filename } = result;
        const blob = await transcriptZipToBlob(result);
        await downloadTranscriptBlob(blob, filename);
      } catch (err) {
        log.error('Transcript export failed', err);
        // A failed export is silent by construction: no download arrives and
        // the console is the only witness. Put the reason on screen (#2845).
        void import('./wc-transcript-export.js')
          .then(({ showTranscriptExportFailure }) => showTranscriptExportFailure(err))
          .catch((noticeErr) => log.error('Transcript export notice failed', noticeErr));
      } finally {
        exportInFlight = false;
      }
    })();
  };
  void import('./wc-nav.js')
    .then(({ wireWcNav }) =>
      wireWcNav({
        refs,
        client,
        workUnits,
        getUnits: () => workUnits.currentUnits(),
        log,
        onExportTranscript,
        shortcuts: refs.shortcuts,
        persistKeyboardTrigger: async (trigger) => {
          const { writer, reader } = await openVfs();
          const { writeShortcutTrigger } = await import('./wc-shortcut-config.js');
          await writeShortcutTrigger({ reader, writer }, trigger);
        },
      })
    )
    .catch((err) => log.error('WC nav wiring failed', err));

  // Push-to-talk: arm the composer's hold-to-dictate gesture and inject the
  // webapp speech controller (builtin Web Speech now, whisper-tiny once its
  // lazy download completes). The controller module stays out of the boot
  // bundle — it only loads here, and the model only downloads on first use.
  void import('../../speech/composer-speech.js')
    .then(({ getComposerSpeech, setComposerSpeechInstanceId }) => {
      const composer = refs.composer as HTMLElement & { speech?: unknown };
      // Scope the page→worker speech-assets bridge to this kernel instance so
      // the PTT warmup auto-stages the on-device assets (R10) before loading.
      setComposerSpeechInstanceId(options.instanceId);
      composer.speech = getComposerSpeech();
      composer.setAttribute('ptt', '');
    })
    .catch((err) => log.error('WC push-to-talk wiring failed', err));
  // Scope the kokoro warmup's speech-assets bridge (R10) to this kernel instance.
  void import('../../speech/speak.js')
    .then(({ setSpeakAssetsInstanceId }) => setSpeakAssetsInstanceId(options.instanceId))
    .catch((err) => log.error('WC say warmup wiring failed', err));

  if (!options.standalone) return undefined;
  return () => {
    void import('../new-session.js')
      .then(({ schedulePendingSessionCatchup }) =>
        schedulePendingSessionCatchup({
          openVfs: async () => (await openVfs()).writer,
          onComplete: (result) => {
            refreshFreezer();
            // Recovered memory landed in the cone's CLAUDE.md after the unit
            // snapshotted its boot prompt; rebuild it (#3921, sibling of #3910).
            // Keyed on `attempted`, not `completed`: the memory append runs
            // before the archive commit, so a failed commit still leaves the
            // bullets on disk while `enrichPendingSession` returns null.
            if (result.attempted > 0) client.reloadSkills();
          },
        })
      )
      .catch((err) => log.warn('Pending session catch-up scheduling failed', err));
  };
}

/**
 * Boot-stage chip and stall overlay for the kernel-ready wait. Lazy-loaded
 * so the overlay module stays out of the first paint. `dismiss` is a no-op
 * until something actually rendered.
 */
function bindKernelBootStatus(doc: Document): {
  onBootProgress: (stage: string) => void;
  onReadyStall: (info: { elapsedMs: number; stalls: number; stage?: string }) => void;
  dismiss: () => void;
} {
  let shown = false;
  const load = (): Promise<typeof import('../boot/boot-stall-overlay.js')> =>
    import('../boot/boot-stall-overlay.js');
  return {
    onBootProgress: (stage) => {
      shown = true;
      void load().then((m) => m.showBootStage(doc, stage));
    },
    onReadyStall: (info) => {
      shown = true;
      void load().then((m) => m.showBootStallOverlay(doc, info));
    },
    dismiss: () => {
      if (!shown) return;
      void load().then((m) => {
        m.removeBootStallOverlay(doc);
        m.removeBootStage(doc);
      });
    },
  };
}

/** Boot the standalone live WC shell: prelude → kernel spawn → attach. */
export async function bootLeaderFloat(
  app: HTMLElement,
  log: BootStageLogger,
  runtimeMode: UiRuntimeMode = 'standalone'
): Promise<void> {
  const {
    browser,
    realCdpTransport,
    instanceId,
    localApiBaseUrl,
    bridgeToken,
    localLickWsUrl,
    extensionDelegateId,
    attachLickForwardingClient,
  } = await setupStandalonePrelude({
    runtimeMode,
    envBaseUrl: import.meta.env.VITE_WORKER_BASE_URL ?? null,
    window,
    log,
  });

  // Floatbar names the serving runtime (npx / sliccstart / hosted / …).
  const { floatKindForRuntimeMode, floatLabelForKind, resolveStandaloneFloatKind } = await import(
    './wc-float-label.js'
  );
  const floatKind =
    runtimeMode === 'standalone'
      ? await resolveStandaloneFloatKind()
      : floatKindForRuntimeMode(runtimeMode);
  const floatLabel = floatLabelForKind(floatKind);

  // #1330: install the reload listener BEFORE spawning — BroadcastChannel doesn't
  // buffer and the worker posts init synchronously, so a late listener would miss
  // a fast boot-time failure.
  if (instanceId) installWorkerStaleAssetReloadListener(instanceId);
  const { syncFsBridgeEnabled, syncFsChannelNonce } = setupSyncFsBootNonce();
  const bootStatus = bindKernelBootStatus(document);
  let kernel!: SpawnedKernelHost<OffscreenClient>;
  let schedulePendingCatchup: (() => void) | undefined;
  // ONE mount path (#2382 D2b): the frame and the chat surface are the shell's,
  // and this float supplies the transport — a spawned kernel worker — plus the
  // workbench that only a kernel can back.
  const { boot } = await mountWcShell(app, log, {
    floatKind,
    floatLabel,
    connect: (boot) => {
      kernel = spawnKernelWorker({
        realCdpTransport,
        // A worker CDP command that finds the page client closed (the /cdp
        // proxy's `upstream-reset`) re-dials through the page BrowserAPI so
        // the bridge URL + token are replayed (issue #2417).
        reconnectCdp: () => browser.reconnectIfNeeded(),
        instanceId,
        makeClient: (transport) =>
          new OffscreenClient(createWcLiveCallbacks(boot.wiring), transport),
        localApiBaseUrl,
        bridgeToken,
        syncFsBridgeEnabled,
        syncFsChannelNonce,
        localLickWsUrl,
        extensionDelegateId,
        // The worker adopts this float's cached remote flags at boot (#2003).
        flagFloat: runtimeMode,
        onWorkerScriptError: () => {
          guardedReload();
        },
        // Slow-boot tolerance (#2007 follow-up, 2026-08-24 field wedge): each
        // zero-progress watchdog window short of the stall limit surfaces a
        // non-destructive overlay instead of bricking to the recovery screen.
        // The shell above is fully wired before `host.ready`, so a late
        // `kernel-worker-ready` resumes the normal boot path with no reload.
        // Boot-progress stages both re-arm that clock and name the step.
        onBootProgress: bootStatus.onBootProgress,
        onReadyStall: bootStatus.onReadyStall,
        // The worker finished booting AFTER the stall budget ran out and the
        // recovery screen rendered. One guarded reload enters the now-warm
        // session; the guard (shared with the stale-asset path) caps it so a
        // pathological boot can't reload-loop.
        onLateReady: () => {
          guardedReload();
        },
      });
      // Seven's upgrade (slicc#4051) flushes then terminates this kernel, and
      // with it the Python realm and process workers, before it reads.
      registerSixKernelStop({ drain: () => kernel.drain(), terminate: () => kernel.dispose() });
      installPageStorageSync({ send: (m) => kernel.client.sendRaw(m) });
      // Extension-leader path only: late-bind the now-minted kernel client into
      // the extension-bridge `onLick` handler so forwarded handoff/upskill licks
      // reach the worker `LickManager`. No-op on every other CDP path.
      attachLickForwardingClient?.(kernel.client);
      const chatHost = createLeaderChatHost(kernel.client);
      return {
        client: ensureWorkUnitClient(boot.wiring),
        host: chatHost,
        workbench: (mounted, chat) => {
          schedulePendingCatchup = attachWcWorkbench(mounted, kernel.client, chat, chatHost, log, {
            instanceId,
            standalone: { browser, floatKind, realCdpTransport, runtimeMode },
            kernelReadyDeadline: {
              pause: () => kernel.pauseReadyDeadline(),
              restart: () => kernel.restartReadyDeadline(),
            },
          });
        },
      };
    },
  });
  // The thread is on screen before the worker can read saved chat. An empty
  // column during that wait is what a reload looks like when history is lost.
  boot.setRestoringSessions(true);

  const { setupSudoStandalone } = await import('../boot/setup-sudo.js');
  await setupSudoStandalone({ log });

  try {
    await kernel.ready;
  } finally {
    // The status hangs off document.body, not #app — on a rejection the
    // recovery screen replaces only #app, so a success-path-only removal
    // would leave "Still starting" floating over the failure UI.
    bootStatus.dismiss();
  }
  // `host.ready` resolves on `kernel-worker-ready`, which the worker posts
  // AFTER its VfsRpcHost attaches — unlike the first scoop-list (the
  // callbacks' onReady), which fires mid-boot while VFS RPCs still fan out
  // into nobody. Re-notify so boot reads (freezer rail) finally land.
  boot.wiring.notifyReady?.();
  boot.setRestoringSessions(false);
  (globalThis as unknown as KernelReadyHolder).__slicc_kernel_ready = true;
  log.info('WC live shell ready', { scoops: kernel.client.getScoops().length });
  schedulePendingCatchup?.();

  // Auto-submit: `node-server --prompt "..."` appends `?prompt=<text>` to
  // the launch URL. Consume it exactly once now that the kernel + controller
  // are ready. `consumeAutoPrompt` strips the param from the URL via
  // `history.replaceState` so reloads don't re-fire.
  const { consumeAutoPrompt } = await import('../boot/auto-prompt.js');
  const autoPrompt = consumeAutoPrompt(window.location.search);
  if (autoPrompt) {
    boot.getController()?.sendUserMessage(autoPrompt);
    log.info('Auto-prompt submitted', { length: autoPrompt.length });
  }
}
