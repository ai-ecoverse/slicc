/**
 * `createKernelHost` — the kernel boot factory.
 *
 * Runs once inside the kernel DedicatedWorker (`kernel-worker.ts`) for
 * every float that hosts the cone: standalone CLI, Electron,
 * hosted-leader, and the hosted leader tab the thin Chrome extension
 * pins. `kernel-worker.ts` is the sole caller — it constructs the
 * `Bridge` (over a `MessagePort` transport) and `BrowserAPI`, invokes
 * `createKernelHost(...)`, and posts `kernel-worker-ready` back to the
 * page once boot completes. The only per-float difference is how CDP
 * traffic leaves the page: a local WebSocket for standalone, versus a
 * `chrome.runtime.connect({ name: 'slicc.cdp-bridge' })` port for the
 * extension. The factory itself is float-agnostic and worker-safe.
 *
 * What the factory wires up:
 *
 *  1. `Orchestrator` with the supplied callbacks + `getBrowserAPI`, and
 *     one `CapabilityBroker` — the adapter for this float's resolved
 *     topology — injected before `orchestrator.init()` so restored scoops
 *     never probe the float (#2276).
 *  2. `bridge.bind(orchestrator, browser)`.
 *  3. Tray-runtime subscription so leader/follower status pushes to the
 *     panel via `bridge.emitTrayRuntimeStatus()`.
 *  4. `orchestrator.init()`. Saved chat is pushed to the panel once
 *     conversation records are loaded, before scoop contexts are created.
 *     Config-owned host folders mount inside it as soon as the shared
 *     filesystem exists (`onSharedFsReady`), before the root cone wave.
 *  5. `publishAgentBridge` on `globalThis.__slicc_agent` (worker-safe;
 *     no chrome.runtime).
 *  6. `registerSessionCostsProvider` (+ `registerSessionBudgetProvider`, the
 *     provider's rolling allowance) — supplemental commands consult
 *     these for the `cost` shell command.
 *  7. `LickManager.init()` + default lick-event handler (route via
 *     `formatLickEventForCone` to the cone or the named target scoop).
 *     Callers that need different routing (the standalone wizard's
 *     onboarding flow) supply `lickEventHandler`.
 *  8. `globalThis.__slicc_lickManager = lickManager`.
 *  9. Retry config-owned host mounts, then `recoverMounts` for everything
 *     else, emitting a `session-reload` lick if any mount needs user
 *     re-consent. Awaited before jshd restore.
 *  9b. Restore enabled `jshd` units after mounts are back, before cone
 *      bootstrap. Held on the first-turn readiness boundary so relaunched
 *      units are live before the cone's first turn.
 *  10. Cone bootstrap (skippable via `skipConeBootstrap`).
 *  11. Upgrade detection.
 *  12. `BshWatchdog` start.
 *
 * What the factory deliberately does NOT do (handled by
 * `kernel-worker.ts` or the page because it varies per float):
 *  - Construct the `BrowserAPI` / CDP transport. The caller passes a
 *    ready-to-use `BrowserAPI` since the extension routes CDP through
 *    the service worker while standalone uses a WebSocket.
 *  - Tray-runtime config sync (uses `window.localStorage`).
 *  - Wiring `dispose` to a lifecycle hook (worker close).
 *
 * The returned `KernelHost.dispose()` cleans up tray subscriptions and
 * the BshWatchdog. Callers wire it to whatever lifecycle hook fits
 * their float.
 */

import { matchLickTargetAlias } from '../base/lick-target-match.js';
import { setLastSeenVersionReader } from '../base/slicc-version.js';
import type { BrowserAPI } from '../cdp/browser-api.js';
import {
  createOwnTabMatcher,
  type DiscoveryEvent,
  NavigationWatcher,
} from '../cdp/navigation-watcher.js';
import { getDiscoveryEnabled } from '../core/discovery-preference.js';
import { getFeatureFlagFloat, isFeatureEnabled } from '../core/feature-flags.js';
import { resolveFloatTopology } from '../core/float-topology.js';
import { isSevenRequired } from '../core/seven-required.js';
import { setMountCapabilityBroker } from '../fs/mount/capability-broker.js';
import type { VirtualFS } from '../fs/virtual-fs.js';
import type { ProbeFetch } from '../net/well-known-probe.js';
import { publishAgentBridge } from '../scoops/agent-bridge.js';
import { formatLickEventForCone, sessionReloadReason } from '../scoops/lick-formatting.js';
import type { LickEvent, LickManager } from '../scoops/lick-manager.js';
import { scoopCanBrowse } from '../scoops/llms-txt-ignore.js';
import type {
  OrchestratorCallbacks,
  Orchestrator as OrchestratorType,
} from '../scoops/orchestrator.js';
import { Orchestrator } from '../scoops/orchestrator.js';
import { subscribeToFollowerTrayRuntimeStatus } from '../scoops/tray-follower-status.js';
import { subscribeToLeaderTrayRuntimeStatus } from '../scoops/tray-leader.js';
import type { ChannelMessage, RegisteredScoop } from '../scoops/types.js';
import {
  publishWorkflowRunManager,
  WORKFLOW_MANAGER_GLOBAL_KEY,
} from '../scoops/workflow-run-manager.js';
import { executeJsCode } from '../shell/jsh-executor.js';
import {
  createAccountStoreEnvSeeder,
  registerProviderEnvSeeder,
} from '../shell/provider-env-seed.js';
import { createProxiedFetch } from '../shell/proxied-fetch.js';
import { makeSentinel, splitSentinel } from '../shell/supplemental-commands/workflow-script.js';
import {
  type CapabilityAdapterId,
  type CapabilityBroker,
  createCapabilityBrokerForTopology,
  type PageGestureChannel,
} from '../work-unit/capability/index.js';
import { rootsOf } from '../work-unit/policy.js';
import { matchDiscoveryRouteCandidate } from './discovery-lick-routing.js';
import { wireEarlyConversationHydration } from './early-conversation-hydration.js';
import { ProcMountBackend } from './proc-mount.js';
import { ProcessManager } from './process-manager.js';
import { installSyncFsResponder } from './realm/sync-fs-responder.js';
import type { SyncFsNonce } from './realm/sync-fs-wire.js';
import type { WsSubscriberRegistry } from './realm/ws-subscribers.js';
import type { KernelFacade } from './types.js';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

export interface KernelHostLogger {
  info(msg: string, ...rest: unknown[]): void;
  warn(msg: string, ...rest: unknown[]): void;
  debug?(msg: string, ...rest: unknown[]): void;
  error?(msg: string, ...rest: unknown[]): void;
}

export interface KernelHostConfig {
  /**
   * DOM container the orchestrator constructs scoop tabs into. Unused
   * at runtime today (stored but never read); the kernel worker passes
   * a stub since it has no DOM. Typed as `HTMLElement` to satisfy the
   * orchestrator constructor.
   */
  container: HTMLElement;

  /**
   * `BrowserAPI` instance. The factory does NOT construct this — the
   * caller supplies the float-specific transport (thin extension wraps
   * `ExtensionBridgeTransport`; standalone wraps a WebSocket-backed
   * `CDPClient`; future kernel-worker wraps a kernel-transport CDP proxy).
   */
  browser: BrowserAPI;

  /**
   * Bridge that converts orchestrator events into wire emissions.
   * `Bridge` satisfies `KernelFacade`. The factory calls
   * `bridge.bind(orchestrator, browser)` after the orchestrator is
   * constructed.
   */
  bridge: KernelFacade;

  /**
   * Orchestrator callbacks bag. Must omit `getBrowserAPI` — the factory
   * supplies that itself from the `browser` arg. Built by the bridge —
   * `Bridge.createCallbacks(bridge)` is the canonical builder.
   */
  callbacks: Omit<OrchestratorCallbacks, 'getBrowserAPI'>;

  /**
   * If true, skip auto-creating a cone scoop when none exist. Used by
   * the extension provider-less tray-join flow where a cone without an
   * API key would dead-end.
   */
  skipConeBootstrap?: boolean;

  /**
   * Override the lick-event handler. Default: route to the named
   * target scoop (or the cone, for untargeted events) using
   * `formatLickEventForCone`. Standalone overrides this with a wrapper
   * that handles welcome-flow onboarding licks before falling through
   * to the default routing.
   */
  lickEventHandler?: (event: LickEvent, ctx: LickRoutingContext) => void;

  /**
   * Logger. Defaults to `console`.
   */
  logger?: KernelHostLogger;

  /**
   * Absolute lick-WS URL override for `startLickWsBridge` (e.g.
   * `ws://localhost:5710/licks-ws`). Set in thin-bridge mode where the
   * hosted leader serves the UI but the node-server lives on a
   * different origin — deriving the URL from `self.location.href` here
   * would dial the UI origin. `null` / undefined falls back to the
   * legacy same-origin derivation. Ignored for topologies without a local
   * node-server (the extension-delegate leader has no lick-ws bridge).
   */
  localLickWsUrl?: string | null;
  /**
   * Per-session nonce naming the sync-fs SW↔responder BroadcastChannel
   * (`syncFsChannelName`). Present only when the page enabled the sync-fs bridge
   * (a controlling SW is confirmed). Distributed only over private paths so
   * realms can't join the channel; see `sync-fs-wire.ts`. Absent → the responder
   * is not installed (realms fall back to the bounded snapshot).
   */
  syncFsChannelNonce?: SyncFsNonce | null;
  /**
   * `location.href` of the page hosting this kernel — SLICC's own leader tab.
   * The `NavigationWatcher` keeps the `Network` domain off that tab so Chrome
   * stops reporting the `/cdp` WebSocket's own traffic back to us as
   * `Network.webSocketFrame*` events (issue #2417: swift-server's inbound pump
   * kills the Chrome leg at 1,000 queued messages). Supplied by
   * `kernel-worker.ts` from `KernelWorkerInitMsg.appPageUrl`; absent → every
   * tab gets `Network`, which is the pre-#2417 behaviour.
   */
  appPageUrl?: string | null;

  /**
   * Privileged-capability adapter for this float (#2276). Default: the
   * adapter for `resolveFloatTopology()`, resolved ONCE here — nothing below
   * the host probes the float. Tests inject a fake.
   */
  capabilityBroker?: CapabilityBroker;
  /**
   * Directory picker + device choosers, which need a page-realm user gesture
   * in EVERY topology and so are a channel rather than a per-adapter op.
   * Omitted leaves `mounts.pickDirectory` / `devices.*` unavailable, which is
   * the pre-#2276 behaviour; slice C wires the real page channel.
   */
  pageGestures?: PageGestureChannel;

  /**
   * Whether this kernel refuses new turns (`seven-required`, W1 item 2),
   * asked at every turn entry. Default: the flag for the float this realm
   * initialised its flags for (`kernel-worker.ts` does that from
   * `KernelWorkerInitMsg.flagFloat` before this factory runs), with cloud-core's
   * `hosted-leader` and Cherry exempt. Tests inject their own.
   */
  sevenRequiredGate?: () => boolean;

  /**
   * Boot-progress heartbeat, called at each boot milestone (orchestrator
   * up, each restored scoop's context, lick manager, cone bootstrap, …).
   * The kernel worker forwards it to the page, which re-arms the
   * kernel-ready watchdog on each — so a slow-but-advancing boot (a large
   * restored session) is never killed by the timeout, while a genuine
   * stall (no progress for the window) still surfaces (#2007). Best-effort.
   */
  onBootProgress?: (stage: string) => void;
}

export interface LickRoutingContext {
  orchestrator: OrchestratorType;
  lickManager: LickManager;
  log: KernelHostLogger;
}

interface KernelHostGlobals {
  __slicc_pm?: ProcessManager;
  __slicc_browser?: BrowserAPI;
  __slicc_lickManager?: LickManager;
  __slicc_wsSubscribers?: WsSubscriberRegistry;
  [WORKFLOW_MANAGER_GLOBAL_KEY]?: unknown;
}

function kernelHostGlobals(): typeof globalThis & KernelHostGlobals {
  return globalThis as typeof globalThis & KernelHostGlobals;
}

interface NavigateLickBody {
  url: string;
  verb: string;
  target: string;
  instruction?: string;
  branch?: string;
  path?: string;
  title?: string;
}

export interface KernelHost {
  orchestrator: OrchestratorType;
  browser: BrowserAPI;
  bridge: KernelFacade;
  lickManager: LickManager;
  sharedFs: VirtualFS | null;
  /**
   * Process manager. Tracks every long-running unit the kernel
   * performs — scoop turns, tool calls, shell execs, jsh scripts.
   * Surfaced by the `ps` / `kill` shell commands and the `/proc`
   * mount.
   */
  processManager: ProcessManager;
  /**
   * Privileged-capability adapter composed for this float (#2276). Scoops
   * and work-unit logic read this; they do not probe the runtime.
   */
  capabilityBroker: CapabilityBroker;
  /**
   * Stop the BshWatchdog and unsubscribe tray-runtime listeners. Idempotent.
   * Callers wire this to their float's lifecycle hook (worker close).
   */
  dispose(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Default lick handler + event-name/id resolvers
// ---------------------------------------------------------------------------

/**
 * Resolve the `eventName` used to label the routed `ChannelMessage`
 * (`senderName = "<channel>:<eventName>"`). Extracted helper consumed by
 * {@link defaultLickEventHandler}.
 */
function resolveLickEventName(event: LickEvent): string | undefined {
  switch (event.type) {
    case 'webhook':
      return event.webhookName;
    case 'sprinkle':
      return event.sprinkleName;
    case 'fswatch':
      return event.fswatchName;
    case 'navigate':
      return event.navigateUrl;
    case 'upgrade':
      return `${event.upgradeFromVersion ?? 'unknown'}→${event.upgradeToVersion ?? 'unknown'}`;
    case 'session-reload':
      return sessionReloadReason(event);
    case 'workflow':
      return event.workflowName ?? event.workflowRunId ?? 'workflow';
    case 'bash':
      return event.bashJobId ?? 'bash';
    case 'jshd':
      return event.jshdName ?? 'jshd';
    case 'preview':
      return event.previewOrigin ?? 'preview';
    case 'discovery':
      return event.discoveryUrl ?? event.discoveryOrigin;
    default:
      return event.cronName;
  }
}

/**
 * Resolve the `eventId` baked into the `ChannelMessage` id
 * (`"<channel>-<eventId>-<Date.now()>"`). Extracted helper consumed by
 * {@link defaultLickEventHandler}.
 */
function resolveLickEventId(event: LickEvent): string | undefined {
  switch (event.type) {
    case 'webhook':
      return event.webhookId;
    case 'sprinkle':
      return event.sprinkleName;
    case 'fswatch':
      return event.fswatchId;
    case 'navigate':
      return event.navigateUrl;
    case 'upgrade':
      return `upgrade-${event.upgradeToVersion ?? 'unknown'}`;
    case 'session-reload':
      return `session-reload-${event.timestamp}`;
    case 'workflow':
      return `workflow-${event.workflowRunId ?? 'unknown'}`;
    case 'bash':
      return `bash-${event.bashJobId ?? 'unknown'}`;
    case 'jshd':
      return `jshd-${event.jshdName ?? 'unknown'}`;
    case 'preview':
      return event.previewConnId ?? `preview-${event.timestamp}`;
    case 'discovery':
      return event.discoveryUrl ?? `discovery-${event.timestamp}`;
    default:
      return event.cronId;
  }
}

/**
 * Default lick event handler. Formats the event via
 * `formatLickEventForCone`, resolves a target scoop (named target or
 * cone), and hands the resulting `ChannelMessage` to
 * `orchestrator.handleMessage`. Drops events that
 * `formatLickEventForCone` returns `null` for.
 *
 * `'sudo-request'` is a special case (Path b in the lick design): the
 * orchestrator's `enqueueSudoRequest` already delivers the actionable
 * message to the cone via `deliverSudoRequestToCone`, AND that delivery
 * (channel `'sudo-request'` ∈ `EXTERNAL_LICK_CHANNELS`) auto-fires the
 * UI chip through `handleMessage`. Re-routing the lick emit through
 * `handleMessage` here would double-deliver to the agent. We skip it.
 */
export function defaultLickEventHandler(event: LickEvent, ctx: LickRoutingContext): void {
  if (event.type === 'sudo-request') {
    ctx.log.debug?.('sudo-request lick: UI-chip-only path; orchestrator owns delivery', {
      lickId: event.lickId,
    });
    return;
  }
  void routeFormattedLickToCone(event, ctx);
}

async function routeFormattedLickToCone(
  event: LickEvent,
  { orchestrator, log }: LickRoutingContext
): Promise<void> {
  const scoops = orchestrator.getScoops();
  const roots = rootsOf(scoops);
  // Two dispositions for a target that resolves to nothing, deliberately
  // different (docs/work-unit.md § Addressing licks): an UNTARGETED lick falls
  // back to the default root — the oldest surviving one — while a TARGETED lick
  // naming a unit that is gone (or never existed) is warned about and dropped,
  // never silently redirected into someone else's chat. Discovery gets one
  // additional ownership signal: a unique URL/domain match in a browsing root's
  // recent agent history. No match or a tie preserves the stable fallback.
  const contextualDiscoveryTarget =
    event.type === 'discovery' && !event.targetScoop
      ? matchDiscoveryRouteCandidate(
          event,
          roots.filter(scoopCanBrowse),
          (root) => orchestrator.getScoopContext?.(root.jid)?.getAgentMessages() ?? []
        )
      : undefined;
  const resolvedTarget: RegisteredScoop | undefined = event.targetScoop
    ? matchLickTargetAlias(scoops, event.targetScoop)
    : (contextualDiscoveryTarget ?? roots[0]);

  if (!resolvedTarget) {
    log.warn('Lick target scoop not found', event.targetScoop);
    return;
  }
  // Reject non-actionable targets before minting an id, so a restricted scoop
  // never leaves a dangling discovery entry in the registry.
  if (event.type === 'discovery' && !scoopCanBrowse(resolvedTarget)) {
    log.debug?.('dropping discovery lick for non-browsing scoop', {
      scoop: resolvedTarget.folder,
    });
    return;
  }

  // Actionable licks are minted + registered BEFORE formatting so the
  // formatter can surface the stable lickId and the built ChannelMessage
  // carries it onto the persisted message + UI chip.
  if (event.type === 'navigate') {
    try {
      const { shouldSkipNavigateUpskill } = await import('../scoops/upskill-lick-skip.js');
      const getConeFs =
        typeof orchestrator.getDefaultConeFs === 'function'
          ? () => orchestrator.getDefaultConeFs()
          : () => null;
      if (await shouldSkipNavigateUpskill(event, getConeFs)) {
        log.debug?.(
          'dropping navigate·upskill lick; advertised skill already installed at that commit'
        );
        return;
      }
    } catch (err) {
      log.warn('navigate·upskill skip check failed; raising card', err);
    }
    event.lickId = orchestrator.registerNavigateLick(event);
  } else if (event.type === 'session-reload') {
    // Session-reload·mount-recovery licks are agent-actionable (lick_confirm
    // re-runs the mount commands); plain reload notices are dismiss-only.
    event.lickId = orchestrator.registerSessionReloadLick(event);
  } else if (event.type === 'upgrade') {
    // Upgrade licks are agent-actionable with a binary mapping: lick_confirm
    // → "Update workspace files" (three-way merge); lick_dismiss → clear.
    event.lickId = orchestrator.registerUpgradeLick(event);
  } else if (event.type === 'discovery') {
    // llms.txt discovery is dismiss-only: dismissal persists its advertising
    // host to /etc/llmstxtignore. ai-catalog discovery stays informational.
    event.lickId = orchestrator.registerDiscoveryLick(event) ?? undefined;
  }

  const formatted = formatLickEventForCone(event);
  if (formatted === null) {
    log.debug?.('dropping lick event with no renderable content', { type: event.type });
    return;
  }

  const eventName = resolveLickEventName(event);
  const eventId = resolveLickEventId(event);
  const channel = event.type;

  const msgId = `${channel}-${eventId}-${Date.now()}`;
  const channelMsg: ChannelMessage = {
    id: msgId,
    chatJid: resolvedTarget.jid,
    senderId: channel,
    senderName: `${channel}:${eventName}`,
    content: formatted.content,
    timestamp: event.timestamp,
    fromAssistant: false,
    channel,
    // Actionable licks (navigate, session-reload, upgrade) carry the minted id
    // so the resolve path (lick_confirm / lick_dismiss, or the handoff human
    // dip) can locate this stored message and flip its rendered card.
    ...(event.lickId ? { lickId: event.lickId } : {}),
  };
  // Fire-and-forget: this routing handler is sync-void (the lick pipeline
  // does not await delivery), so surface a rejection to the log rather
  // than letting it float unhandled.
  void orchestrator.handleMessage(channelMsg).catch((err: unknown) => {
    log.warn('Lick message routing failed', { channel, eventName, error: String(err) });
  });
}

// ---------------------------------------------------------------------------
// Boot-phase helpers (extracted from createKernelHost for size/complexity).
// Each takes the locals it needs and returns what the body threads onward;
// ordering of side effects is preserved by the call order in the factory.
// ---------------------------------------------------------------------------

/**
 * Steps 1–4b: construct the orchestrator + process manager, publish their
 * globals, bind the bridge, wire tray-runtime subscriptions, init the
 * orchestrator, and seed the bridge's chat buffers. Ordering of these side
 * effects is load-bearing and preserved verbatim from the original inline
 * sequence. Returns the locals the factory threads onward.
 */
async function bootOrchestrator(
  container: HTMLElement,
  browser: BrowserAPI,
  bridge: KernelFacade,
  callbacks: Omit<OrchestratorCallbacks, 'getBrowserAPI'>,
  config: KernelHostConfig
): Promise<{
  processManager: ProcessManager;
  orchestrator: OrchestratorType;
  unsubLeader: () => void;
  unsubFollower: () => void;
  sharedFs: VirtualFS | null;
  capabilityBroker: CapabilityBroker;
}> {
  // 1. Construct orchestrator + process manager. The manager is the
  // single source of truth for live processes — every scoop turn,
  // tool call, shell exec, jsh script registers here. Surfaced via
  // `KernelHost.processManager` so callers (kernel-worker boot
  // wiring it into `TerminalSessionHost`, the `ps` / `kill` shell
  // commands) share one table.
  const processManager = new ProcessManager();
  const orchestrator = new Orchestrator(container, {
    ...callbacks,
    getBrowserAPI: () => browser,
  });
  orchestrator.setProcessManager(processManager);
  // The seven gate is read per turn, not once: a central flag refresh or a
  // local `flags set seven-required` reaches a running kernel.
  orchestrator.setSevenRequiredGate(
    config.sevenRequiredGate ?? (() => isSevenRequired(getFeatureFlagFloat()))
  );
  // One broker for the float, before `init()` restores scoops (#2276). The
  // topology is resolved exactly once, here: the annotation is also the
  // compile-time check that `FloatTopology` and `CapabilityAdapterId` still
  // name the same four transports.
  const topology: CapabilityAdapterId = resolveFloatTopology();
  const capabilityBroker =
    config.capabilityBroker ??
    createCapabilityBrokerForTopology(topology, {
      ...(config.pageGestures ? { pageGestures: config.pageGestures } : {}),
    });
  orchestrator.setCapabilityBroker(capabilityBroker);
  // `fs/mount/` transports (`signed-fetch.ts`) read this module-level fact
  // instead of taking constructor injection — mount construction happens
  // far below any composition root (#2276 slice C). Set before
  // `orchestrator.init()` mounts the shared FS, below.
  setMountCapabilityBroker(capabilityBroker);
  // Fallback global for shell scripts / `.jsh` callers that can't
  // accept constructor injection. `ps` prefers the DI path when the
  // supplemental command is constructed via
  // `createSupplementalCommands`.
  kernelHostGlobals().__slicc_pm = processManager;
  // Publish the selected provider's API key to realm scripts under its SDK
  // env name (`AI_GATEWAY_API_KEY`, `OPENAI_API_KEY`, …) so embedded agent
  // runtimes (e.g. the `fx` skill in ai-ecoverse/skills) need no credential
  // plumbing.
  registerProviderEnvSeeder(createAccountStoreEnvSeeder());
  // Expose the BrowserAPI so the OAuth intercept launcher
  // (`providers/intercepted-oauth.ts`) can reach the active CDP
  // transport without dragging in BrowserAPI as a constructor dep.
  kernelHostGlobals().__slicc_browser = browser;

  // 2. Bind bridge — sets up the wire listener and persistence store.
  await bridge.bind(orchestrator, browser);

  // 3. Tray-runtime subscriptions so the panel sees status changes the
  //    moment they happen (otherwise the panel's avatar popover would
  //    be stuck at 'inactive' until the next snapshot push).
  const unsubLeader = subscribeToLeaderTrayRuntimeStatus(() => bridge.emitTrayRuntimeStatus());
  const unsubFollower = subscribeToFollowerTrayRuntimeStatus(() => bridge.emitTrayRuntimeStatus());

  // 4. Init orchestrator (loads persisted scoops, mounts the shared FS).
  //    Root contexts are created here. Child contexts continue in the
  //    background, so lick init, mount restore, and cone bootstrap do not
  //    grow with scoop count. Each context still emits a boot-progress
  //    heartbeat (#2007). Saved chat is pushed from inside init, before
  //    that restore, via the hook registered here.
  //    Host-table mounts need no picker. Apply them the moment the shared
  //    FS exists — inside init, before the root cone wave — so the wave
  //    and the background child pass both see `/mnt/<target>`.
  wireEarlyConversationHydration(orchestrator, bridge);
  const bootLog = config.logger ?? console;
  await orchestrator.init(config.onBootProgress, {
    onSharedFsReady: async (fs) => {
      try {
        const { applyConfiguredHostMounts } = await import('../fs/auto-mount-table.js');
        await applyConfiguredHostMounts(fs, bootLog);
      } catch (err) {
        bootLog.warn('Configured host mounts failed', err);
      }
      config.onBootProgress?.('host-mounts-applied');
    },
  });

  // 4b. Fill any buffer the early pass left empty (a record that was not
  // readable yet). Buffers that already hold the saved transcript are
  // skipped, and publish is a no-op when the early pass already told the
  // panel — a second replace would race a live turn. Still before
  // `kernel-worker-ready`, so the first post-reload turn extends the
  // restored history instead of starting a new one.
  await bridge.hydrateBuffersFromRecords();
  bridge.publishHydratedTranscripts();

  // 5 (caller): publish agent bridge for the `agent` shell command.
  const sharedFs = orchestrator.getSharedFS();
  return { processManager, orchestrator, unsubLeader, unsubFollower, sharedFs, capabilityBroker };
}

/**
 * Steps 6 + 7: register the session-costs provider for the `cost` shell
 * command, then init the LickManager, attach it to the orchestrator, and
 * install the lick→cone routing handler (the caller's override, or
 * `defaultLickEventHandler`). Returns the initialized LickManager.
 */
async function initCostsAndLickManager(
  orchestrator: OrchestratorType,
  config: KernelHostConfig,
  log: KernelHostLogger
): Promise<LickManager> {
  // 6. Register session-costs provider for the `cost` shell command.
  const { registerSessionBudgetProvider, registerSessionCostsProvider } = await import(
    '../shell/supplemental-commands/cost-command.js'
  );
  registerSessionCostsProvider((scope) => orchestrator.getSessionCostsForCommand(scope));
  const { refreshBudgetWindow } = await import('../providers/budget-usage-source.js');
  registerSessionBudgetProvider(() => refreshBudgetWindow());

  // 7. LickManager init + lick→cone routing.
  const { getLickManager } = await import('../scoops/lick-manager.js');
  const lickManager = getLickManager();
  await lickManager.init();
  orchestrator.setLickManager(lickManager);

  const lickHandler = config.lickEventHandler ?? defaultLickEventHandler;
  const routingCtx: LickRoutingContext = { orchestrator, lickManager, log };
  lickManager.setEventHandler((event) => lickHandler(event, routingCtx));
  return lickManager;
}

/**
 * Step 10: bootstrap a cone scoop if none exists. The caller gates on
 * `!skipConeBootstrap`.
 */
async function bootstrapCone(orchestrator: OrchestratorType): Promise<void> {
  const allScoops = orchestrator.getScoops();
  const hasRoot = rootsOf(allScoops).length > 0;
  if (!hasRoot) {
    await orchestrator.registerScoop({
      jid: `cone_${Date.now()}`,
      name: 'Cone',
      folder: 'cone',
      parentJid: null,
      requiresTrigger: false,
      assistantLabel: 'sliccy',
      addedAt: new Date().toISOString(),
    });
  }
}

/**
 * Step 7b: publish the workflow run manager on `globalThis.__slicc_workflows`.
 * Sentinel ownership: the manager NEVER invents a sentinel — the command builds
 * it and threads it through `WorkflowStartOptions.sentinel`. For sentinel
 * handling, the deps supply only `makeRunId` (a short id derived from
 * `makeSentinel()`, the fallback when the command doesn't pass its own runId)
 * and `splitResult` (`splitSentinel`) — the sentinel itself is built by the
 * command and threaded via `WorkflowStartOptions.sentinel`. (The deps also wire
 * the float-specific `runRealm`/`sharedFs`/`processManager`/`fireLick`/
 * `getStartingRoot`.)
 */
function publishWorkflowRunManagerForHost(deps: {
  orchestrator: OrchestratorType;
  processManager: ProcessManager;
  lickManager: LickManager;
  sharedFs: VirtualFS;
}): void {
  const { orchestrator, processManager, lickManager, sharedFs } = deps;
  publishWorkflowRunManager({
    sharedFs,
    getStartingRoot: (parentJid) => {
      // Only a ROOT's completion is delivered as a lick; a scoop's stays in
      // `workflow status`, unchanged. Stamping the starting root's folder is
      // the same rule `ownLickTargetFor` applies to background bash and
      // `fswatch`: the oldest root is where an untargeted lick already lands,
      // so its folder is not worth spending as an alias (#2311).
      const roots = rootsOf(orchestrator.getScoops());
      const root = roots.find((r) => r.jid === parentJid);
      if (!root) return null;
      return { jid: root.jid, lickTarget: root.jid === roots[0]?.jid ? undefined : root.folder };
    },
    fireLick: (event) => lickManager.emitEvent(event),
    processManager,
    // `CommandContextLike` is a structural subset of `executeJsCode`'s ctx
    // param, so this cast is safe — the real full ctx flows through at runtime.
    runRealm: (code, argv, ctx) =>
      executeJsCode(code, argv, ctx as unknown as Parameters<typeof executeJsCode>[2], undefined, {
        filename: argv[1],
      }),
    // Takes a 12-char id from the sentinel; collision risk is acceptable
    // because run ids are session-scoped and live only in the in-memory
    // registry Map.
    makeRunId: () => makeSentinel().slice('WF_RESULT_'.length, 'WF_RESULT_'.length + 12),
    splitResult: (stdout, sentinel) => splitSentinel(stdout, sentinel),
  });
}

/**
 * Step 8a-pre: construct the `browser.websocket` subscriber registry +
 * page-side CDP bridge. The registry owns the resolved sink dispatchers so
 * `browser.websocket` is end-to-end functional in both floats. Returns both
 * so the caller can publish the registry on globalThis and dispose both on
 * teardown.
 */
async function buildWsSubscriberRegistry(deps: {
  browser: BrowserAPI;
  lickManager: LickManager;
  orchestrator: OrchestratorType;
  sharedFs: VirtualFS | null | undefined;
  log: KernelHostLogger;
}): Promise<{ wsBridge: { dispose(): void }; wsRegistry: WsSubscriberRegistry }> {
  const { browser, lickManager, orchestrator, sharedFs, log } = deps;
  const { CdpWsPageBridge } = await import('../cdp/cdp-ws-page-bridge.js');
  const { WsSubscriberRegistry } = await import('./realm/ws-subscribers.js');
  const wsBridge = new CdpWsPageBridge({ browser });
  const wsRegistry = new WsSubscriberRegistry({
    bridge: wsBridge,
    webhooks: { has: (id) => lickManager.getWebhook(id) !== undefined },
    dispatcher: {
      webhook: (id, payload) => {
        lickManager.handleWebhookEvent(id, {}, payload);
      },
      scoop: (jid, payload) => {
        const scoop = orchestrator.getScoops().find((s) => s.jid === jid);
        if (!scoop) {
          log.warn?.('browser.websocket: scoop sink not found', { jid });
          return;
        }
        const msg: ChannelMessage = {
          id: `ws-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
          chatJid: jid,
          senderId: 'browser.websocket',
          senderName: 'browser.websocket',
          content: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
          timestamp: new Date().toISOString(),
          fromAssistant: false,
          channel: 'browser.websocket',
        };
        // Rejects while `seven-required` is closed; one log line per frame,
        // not an unhandled rejection in the worker's error telemetry.
        void orchestrator.handleMessage(msg).catch((err: unknown) => {
          log.warn('browser.websocket: scoop sink delivery failed', { jid, error: String(err) });
        });
      },
      vfs: async (path, payload) => {
        if (!sharedFs) return;
        const line = (typeof payload === 'string' ? payload : JSON.stringify(payload)) + '\n';
        let existing = '';
        try {
          const cur = await sharedFs.readFile(path);
          existing = typeof cur === 'string' ? cur : new TextDecoder().decode(cur);
        } catch {
          /* file does not exist yet */
        }
        await sharedFs.writeFile(path, existing + line);
      },
      log: (payload) => {
        log.info?.('browser.websocket frame', { payload });
      },
    },
  });
  return { wsBridge, wsRegistry };
}

/**
 * Step 8a: start the `/licks-ws` bridge to the node-server (node-rest floats
 * only — the caller gates on `shouldStartLickWsBridge()`). Returns the stop
 * handle or `null` on failure. Bridge failure is functionally identical to
 * webhook/crontask/handoff lick delivery being non-functional for the rest of
 * the session — so it's surfaced via `error` (falling back through `warn` and
 * a console fallback so we NEVER throw a TypeError inside the catch and lose
 * the original failure).
 */
async function startLickWsBridgeForHost(
  lickManager: LickManager,
  log: KernelHostLogger,
  localLickWsUrl: string | null | undefined,
  sharedFs: VirtualFS | null
): Promise<(() => void) | null> {
  try {
    const { startLickWsBridge } = await import('../scoops/lick-ws-bridge.js');
    const { HostFsMountBackend } = await import('../fs/mount/backend-hostfs.js');
    const handle = startLickWsBridge(lickManager, {
      locationHref: self.location.href,
      lickWsUrl: localLickWsUrl ?? null,
      onHostfsInvalidate: (event) => {
        if (!sharedFs) return;
        const backend = sharedFs.getMountBackend(event.mount);
        if (!(backend instanceof HostFsMountBackend)) {
          log.debug?.('hostfs_invalidate for unknown/non-hostfs mount', {
            mount: event.mount,
          });
          return;
        }
        void backend.applyHostInvalidation(event.paths).catch((err) => {
          log.warn('hostfs_invalidate apply failed', {
            mount: event.mount,
            error: err instanceof Error ? err.message : String(err),
          });
        });
      },
    });
    return handle.stop;
  } catch (err) {
    const errFn =
      log.error?.bind(log) ??
      log.warn.bind(log) ??
      ((msg: string, fields?: unknown) => console.error('[lick-ws-bridge]', msg, fields));
    errFn(
      'Failed to start lick-ws bridge — webhook / crontask / handoff lick delivery is non-functional in this session',
      { error: err instanceof Error ? err.message : String(err) }
    );
    return null;
  }
}

/**
 * Step 8b: start the CDP-level NavigationWatcher. Called unconditionally; it
 * self-skips when the CDP transport is the thin extension's `chrome.debugger`
 * Port bridge (`transport.isExtensionBridge`), because that bridge rejects the
 * sessionless `Target.setDiscoverTargets` the watcher sends on start (it shims
 * only a few session-scoped `Target.*` commands), so the watcher would tear
 * down immediately. Handoffs there flow through the service worker's
 * `chrome.webRequest` observer instead.
 */
function startNavigationWatcherForHost(
  browser: BrowserAPI,
  lickManager: LickManager,
  log: KernelHostLogger,
  appPageUrl: string | null | undefined
): (() => Promise<void>) | null {
  const transport = browser.getTransport();
  if (transport.isExtensionBridge) {
    log.debug?.(
      'Skipping NavigationWatcher: extension-bridge transport rejects sessionless ' +
        'Target.* discovery; the service worker observes handoffs via chrome.webRequest'
    );
    return null;
  }
  try {
    const navWatcher = new NavigationWatcher(
      transport,
      (event) => {
        const body: NavigateLickBody = {
          url: event.url,
          verb: event.verb,
          target: event.target,
        };
        if (event.instruction != null) body.instruction = event.instruction;
        if (event.branch != null) body.branch = event.branch;
        if (event.path != null) body.path = event.path;
        if (event.title != null) body.title = event.title;
        lickManager.emitEvent({
          type: 'navigate',
          navigateUrl: event.url,
          targetScoop: undefined,
          timestamp: new Date().toISOString(),
          body,
        });
      },
      {
        ...buildDiscoveryWatcherOptions(lickManager),
        // Keep `Network` off SLICC's own leader tab. `appPageUrl` is fixed for
        // the life of the worker — the page is gone the moment it navigates
        // away — so a constant getter is the whole contract the matcher needs.
        isOwnTab: createOwnTabMatcher(() => appPageUrl ?? null),
      }
    );
    void navWatcher.start();
    return () => navWatcher.stop();
  } catch (err) {
    log.warn('Failed to start NavigationWatcher', err);
    return null;
  }
}

/**
 * Build the discovery wiring for the NavigationWatcher. Both ARD vectors
 * (`rel="ai-catalog"` header + well-known probe) run through the shared
 * proxied fetch so the background probe inherits the CLI/Electron CORS bypass,
 * and each hit is emitted as a `discovery` lick — LickManager dedups repeats by
 * artifact identity (`discoveryOrigin` + `discoveryKind` + `discoveryUrl`).
 */
function buildDiscoveryWatcherOptions(lickManager: LickManager): {
  onDiscovery: (event: DiscoveryEvent) => void;
  probeFetch: ProbeFetch;
  isDiscoveryEnabled: () => boolean;
} {
  const proxiedFetch = createProxiedFetch();
  // Adapt the `SecureFetch` result shape to the pure probe's `ProbeResponse`.
  // The probe's AbortSignal is honored via a race so a hung request still
  // resolves within the probe timeout (SecureFetch ignores `signal`).
  const probeFetch: ProbeFetch = async (url, init) => {
    const doFetch = proxiedFetch(url, { method: init?.method ?? 'GET' });
    const signal = init?.signal;
    const res = signal
      ? await Promise.race([
          doFetch,
          new Promise<never>((_resolve, reject) => {
            if (signal.aborted) {
              reject(new Error('aborted'));
              return;
            }
            signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
          }),
        ])
      : await doFetch;
    const headers = res.headers as Record<string, string> | undefined;
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      headers: {
        get(name: string): string | null {
          if (!headers) return null;
          // SecureFetch returns lowercased header keys (fetch Headers), but
          // fall back to the raw name defensively.
          return headers[name.toLowerCase()] ?? headers[name] ?? null;
        },
      },
    };
  };

  return {
    onDiscovery: (event: DiscoveryEvent) => {
      lickManager.emitEvent({
        type: 'discovery',
        targetScoop: undefined,
        timestamp: new Date().toISOString(),
        discoveryOrigin: event.origin,
        discoveryKind: event.kind,
        discoveryUrl: event.url,
        discoverySource: 'live-navigation',
        body: {
          origin: event.origin,
          kind: event.kind,
          url: event.url,
          targetId: event.targetId,
        },
      });
    },
    probeFetch,
    // Consulted per response so flipping the setting takes effect live. The
    // worker's `localStorage` shim mirrors the leader tab's setting write.
    isDiscoveryEnabled: () => getDiscoveryEnabled(),
  };
}

/**
 * Step 10b: repeat a model request the previous page life cut off, or hand its
 * lost tool calls to the agent as a `session-reload` lick. Runs after cone
 * bootstrap so every unit (and the lick route) is live; never awaited — a
 * resumed turn runs as long as the model takes. Best-effort: a failure leaves
 * the units idle, exactly as before recovery existed.
 */
async function recoverInterruptedWorkForHost(
  orchestrator: OrchestratorType,
  lickManager: LickManager,
  log: KernelHostLogger
): Promise<void> {
  try {
    const outcomes = await orchestrator.recoverInterruptedWork((event) =>
      lickManager.emitEvent(event)
    );
    if (outcomes.length > 0) log.info('Recovered work interrupted by a reload', { outcomes });
  } catch (err) {
    log.warn('Reload recovery failed', err);
  }
}

/**
 * Step 9: restore persisted mounts. MUST run AFTER `setEventHandler` so the
 * `session-reload` lick this may emit routes through the installed handler.
 * The caller gates on `sharedFs` being present and awaits this before jshd
 * restore so units that read mounted paths see them.
 */
/**
 * Step 9b: relaunch every enabled jshd unit. Awaited after mount recovery
 * and before cone bootstrap so restore finishes before the first turn.
 * The body is lazily imported so the supervisor stays out of the worker's
 * eager first-load graph.
 */
async function restoreMountsThenJshd(
  sharedFs: VirtualFS | null | undefined,
  processManager: ProcessManager,
  lickManager: LickManager,
  log: KernelHostLogger,
  progress: (stage: string) => void,
  orchestrator: OrchestratorType
): Promise<void> {
  if (!sharedFs) return;
  await recoverPersistedMounts(sharedFs, lickManager, log);
  progress('mounts-restored');
  await restoreJshdUnits(sharedFs, processManager, lickManager, log, orchestrator);
  progress('jshd-restored');
  await restoreMcpPublication(sharedFs, log);
}

async function restoreJshdUnits(
  sharedFs: VirtualFS,
  processManager: ProcessManager,
  lickManager: LickManager,
  log: KernelHostLogger,
  orchestrator: OrchestratorType
): Promise<void> {
  try {
    const { restoreEnabledJshdUnits } = await import(
      '../shell/supplemental-commands/jshd/restore.js'
    );
    const sudoManager = orchestrator.getSudoManager();
    await restoreEnabledJshdUnits({
      fs: sharedFs,
      processManager,
      lickManager,
      ...(sudoManager
        ? { sudo: { broker: sudoManager.getBroker(), getPolicy: () => sudoManager.getPolicy() } }
        : {}),
    });
  } catch (err) {
    log.warn('jshd restore failed', err);
  }
}

/**
 * Republish an `mcp --serve` set after reload. The listener installs
 * immediately. The tray round-trip is background work inside the import,
 * so a down leader cannot hold cone bootstrap.
 */
async function restoreMcpPublication(sharedFs: VirtualFS, log: KernelHostLogger): Promise<void> {
  try {
    const { restoreMcpServe } = await import('../shell/mcp/serve-runtime.js');
    const { executeJshFile } = await import('../shell/jsh-executor.js');
    const { textAsStdin } = await import('../shell/just-bash-compat.js');
    const { createCommandContext } = await import('just-bash');
    const { DEFAULT_HOME_DIR } = await import('../shell/home-dir.js');
    const { DEFAULT_SHELL_PATH } = await import('../shell/jsh-discovery.js');
    const env = new Map<string, string>([
      ['HOME', DEFAULT_HOME_DIR],
      ['PATH', DEFAULT_SHELL_PATH],
      ['PWD', '/workspace'],
    ]);
    await restoreMcpServe(textFsFrom(sharedFs), async (scriptPath, argv, stdin) => {
      const ctx = createCommandContext({
        fs: sharedFs as unknown as Parameters<typeof createCommandContext>[0]['fs'],
        cwd: '/workspace',
        env,
        stdin: textAsStdin(stdin ?? ''),
      });
      const result = await executeJshFile(scriptPath, argv, ctx);
      return { stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode };
    });
  } catch (err) {
    log.warn('mcp serve restore failed', err);
  }
}

function textFsFrom(fs: VirtualFS) {
  return {
    readFile: async (path: string) => {
      const content = await fs.readFile(path);
      return typeof content === 'string' ? content : new TextDecoder().decode(content);
    },
    writeFile: async (path: string, content: string) => {
      await fs.writeFile(path, content);
    },
    exists: (path: string) => fs.exists(path),
    mkdir: async (path: string) => {
      if (await fs.exists(path)) return;
      await fs.mkdir(path, { recursive: true });
    },
  };
}

async function recoverPersistedMounts(
  sharedFs: VirtualFS,
  lickManager: LickManager,
  log: KernelHostLogger
): Promise<void> {
  try {
    const { getAllMountEntries } = await import('../fs/mount-table-store.js');
    const { recoverMounts } = await import('../fs/mount-recovery.js');
    // Retry config-owned host mounts (also applied at the start of
    // orchestrator.init). `applyConfiguredHostMounts` replaces a non-hostfs
    // backend at a table target and purges its persisted row plus any armed
    // `pendingMount:term:` handle. Returned mappings are the owned targets.
    const { applyConfiguredHostMounts, withoutHostMountedTargets } = await import(
      '../fs/auto-mount-table.js'
    );
    const hostMounted = await applyConfiguredHostMounts(sharedFs, log);
    const allEntries = await getAllMountEntries();
    const entries = withoutHostMountedTargets(allEntries, hostMounted);
    if (entries.length === 0) return;
    const { needsRecovery } = await recoverMounts(entries, sharedFs, log);
    if (needsRecovery.length === 0) return;
    lickManager.emitEvent({
      type: 'session-reload',
      targetScoop: undefined,
      timestamp: new Date().toISOString(),
      body: { reason: 'mount-recovery', mounts: needsRecovery },
    });
  } catch (err) {
    log.warn('mount recovery failed', err);
  }
}

/**
 * Step 0: publish the "last seen version" marker reader for the shell.
 *
 * `upgrade status` lives in the shell layer and cannot import the scoops-owned
 * reader itself, and the marker is only meaningful in this realm — the same one
 * that runs upgrade detection (step 11). Registered synchronously at the top of
 * `createKernelHost`, before any shell can exist, so no command ever sees an
 * unwired marker.
 *
 * The body is lazily imported, so this costs nothing at boot, and it reads the
 * live IndexedDB marker on every call rather than caching a value: a snapshot
 * would go stale the moment `recordVersionSeen` advances it, and would still be
 * empty during the window before fire-and-forget detection completes — exactly
 * when `upgrade status` would wrongly report no merge pending.
 *
 * Exported for the wiring test — a reader that is documented but never
 * registered is exactly the failure mode this replaced.
 */
export function publishLastSeenVersionReader(): void {
  setLastSeenVersionReader(async () => {
    const { getLastSeenVersion } = await import('../scoops/upgrade-detection.js');
    return getLastSeenVersion();
  });
}

/**
 * Step 11: upgrade detection (fire-and-forget). MUST run after cone bootstrap
 * so an upgrade lick has a routable target. The caller gates on `sharedFs`.
 */
function scheduleUpgradeDetection(lickManager: LickManager, log: KernelHostLogger): void {
  void (async () => {
    try {
      const { detectUpgrade, recordVersionSeen } = await import('../scoops/upgrade-detection.js');
      const result = await detectUpgrade();
      if (!result.isUpgrade || result.lastSeen === null) return;
      lickManager.emitEvent({
        type: 'upgrade',
        targetScoop: undefined,
        timestamp: new Date().toISOString(),
        upgradeFromVersion: result.lastSeen,
        upgradeToVersion: result.bundled.version,
        body: {
          from: result.lastSeen,
          to: result.bundled.version,
          releasedAt: result.bundled.releasedAt,
        },
      });
      await recordVersionSeen(result.bundled.version);
    } catch (err) {
      log.warn('Upgrade detection failed', err);
    }
  })();
}

/**
 * Step 12: start the BshWatchdog + ScriptCatalog. The caller gates on
 * `sharedFs`. Returns the two teardown handles (or `null`s on failure) so the
 * factory can wire them into `dispose()`.
 */
async function startBshWatchdogForHost(
  sharedFs: VirtualFS,
  browser: BrowserAPI,
  log: KernelHostLogger
): Promise<{ bshWatchdogStop: (() => void) | null; scriptCatalogDispose: (() => void) | null }> {
  try {
    const { BshWatchdog } = await import('../shell/bsh-watchdog.js');
    const { ScriptCatalog } = await import('../shell/script-catalog.js');
    const sc = new ScriptCatalog({
      jshFs: sharedFs,
      bshFs: sharedFs,
      watcher: sharedFs.getWatcher(),
    });
    const wd = new BshWatchdog({
      browserAPI: browser,
      scriptCatalog: sc,
      fs: sharedFs,
    });
    void wd.start();
    return { bshWatchdogStop: () => wd.stop(), scriptCatalogDispose: () => sc.dispose() };
  } catch (err) {
    log.warn('Failed to start BSH watchdog', err);
    return { bshWatchdogStop: null, scriptCatalogDispose: null };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

/**
 * The kernel host starts the `/licks-ws` bridge only when a local node-server
 * exists (topology `node-rest`): standalone thin-bridge, electron, hosted
 * cone, serve-only. Extension-delegate (and the unreachable extension-direct)
 * have no node-server — their licks arrive via the tray worker — so the
 * bridge MUST NOT start there or it dials a dead `wss://.../licks-ws`.
 *
 * Takes the float's topology as resolved ONCE in `bootOrchestrator`
 * (`capabilityBroker.adapter`) rather than re-probing `hasLocalNodeServer()`
 * — same fact, one resolution (#2276).
 */
export function shouldStartLickWsBridge(adapter: CapabilityAdapterId): boolean {
  return adapter === 'node-rest';
}

/**
 * Step 8b: the gelatiere seam for the `gelatiere` shell command and — with
 * the `memory-v2` flag on — the unit itself plus its nightly crontask.
 * Everything here is lazy and fire-and-forget: the unit module and the store
 * module (which carries the bundled GELATIERE.md) stay out of the worker's
 * eager bundle, and the host never waits on a unit registration. The seam
 * lands a tick after boot; the command reports "not booted yet" until then.
 */
function publishGelatiere(
  orchestrator: OrchestratorType,
  lickManager: LickManager,
  sharedFs: VirtualFS | null,
  log: KernelHostLogger
): void {
  void import('../scoops/gelatiere-unit.js')
    .then(async (unit) => {
      const seam = unit.createGelatiereSeam(orchestrator, lickManager);
      unit.publishGelatiereSeam(seam);
      if (!sharedFs || !isFeatureEnabled('memory-v2')) {
        // Flag off: a nightly persisted while it was on must not keep firing.
        await unit.haltGelatiere(seam);
        return;
      }
      const { loadGelatiereConfig } = await import('../base/gelatiere-store.js');
      const config = await loadGelatiereConfig(sharedFs);
      await unit.bootGelatiere(seam, config.nightly, config.allowedCommands);
    })
    .catch((err) => log.warn('gelatiere seam failed to publish', err));
}

/**
 * Step 8c: the memory-curation seam for the `memory` shell command.
 * `memory curate` runs the same agentic pass the session freezer runs,
 * through the worker's shared FS and the already-published agent bridge.
 * Lazy for the same reason as the gelatiere seam: the agentic-memory module
 * (and the bundled MEMORY.md it pulls in) stays out of the eager bundle.
 *
 * With `memory-v2` on this also starts the P7 scheduled health check
 * (`scoops/memory-health.ts`): the RUNTIME verifies the curation ledger and
 * the memory files on a schedule — boot + daily — persisting the numbers to
 * `/sessions/.curation/health.json` and logging loudly on failure, so memory
 * upkeep is checked by code rather than requested of the model. Returns the
 * cancel function for `dispose()`.
 */
function publishMemoryCuration(sharedFs: VirtualFS | null, log: KernelHostLogger): () => void {
  if (!sharedFs) return () => {};
  void import('../scoops/memory-curation-seam.js')
    .then((seam) => seam.publishMemorySeam(seam.createMemorySeam(sharedFs)))
    .catch((err) => log.warn('memory seam failed to publish', err));
  let cancelled = false;
  let cancel: (() => void) | null = null;
  if (isFeatureEnabled('memory-v2')) {
    void import('../scoops/memory-health.js')
      .then((health) => {
        if (cancelled) return;
        cancel = health.scheduleMemoryHealthChecks(sharedFs, { log });
      })
      .catch((err) => log.warn('memory health check failed to schedule', err));
  }
  return () => {
    cancelled = true;
    cancel?.();
  };
}

/** Step 5: the `agent` command's bridge, which needs a shared FS. */
function publishAgentSeams(
  orchestrator: Parameters<typeof publishAgentBridge>[0],
  sharedFs: Parameters<typeof publishAgentBridge>[1] | null,
  log: KernelHostLogger
): void {
  if (!sharedFs) {
    log.warn('AgentBridge not published — orchestrator.getSharedFS() returned null');
    return;
  }
  publishAgentBridge(orchestrator, sharedFs, orchestrator.getSessionStore());
}

/**
 * Register the approver runner used by `agent`-gated biscotto seats.
 *
 * Lives here because it needs BOTH the agent bridge and the shared VFS, which
 * only the boot step holds; the orchestrator reaches it through the seam in
 * `scoops/approver-agent.ts`. A leader that never calls this has every
 * `agent`-gated seat fail closed, which is the correct default.
 */
export async function createKernelHost(config: KernelHostConfig): Promise<KernelHost> {
  const { container, browser, bridge, callbacks, skipConeBootstrap = false } = config;
  const log: KernelHostLogger = config.logger ?? console;
  const progress = (stage: string): void => config.onBootProgress?.(stage);

  // 0. Publish the marker reader `upgrade status` reads (before any shell exists).
  publishLastSeenVersionReader();

  // Steps 1–4b: construct + init the orchestrator, bind the bridge, wire tray
  // subs, seed chat buffers. See `bootOrchestrator` for the per-step detail.
  const { processManager, orchestrator, unsubLeader, unsubFollower, sharedFs, capabilityBroker } =
    await bootOrchestrator(container, browser, bridge, callbacks, config);
  progress('orchestrator-ready');
  publishAgentSeams(orchestrator, sharedFs, log);

  // 5b. Mount /proc on the shared FS. `mountInternal` keeps it out
  // of `listMounts()` (so scoops can't see it), out of `mount list`,
  // and unpersisted (every reload starts fresh). The backend reads
  // from the same `processManager` the kernel host uses, so
  // `cat /proc/<pid>/status` always reflects the live table.
  if (sharedFs) {
    try {
      await sharedFs.mountInternal('/proc', new ProcMountBackend(processManager));
    } catch (err) {
      log.warn('Failed to mount /proc', err);
    }
  }

  // (Step 5c, the legacy LightningFS-IDB → OPFS migration, was removed:
  // every active profile has long since migrated, and the boot-time copy
  // could resurrect stale legacy content — e.g. sprinkles deleted from
  // OPFS reappearing from the old IDB. The legacy database is never read
  // anymore; `slicc-fs-cleanup` deletes it on explicit request.)

  // 6. Register session-costs provider for the `cost` shell command;
  //    7. init the LickManager + wire lick→cone routing.
  const lickManager = await initCostsAndLickManager(orchestrator, config, log);
  progress('lick-manager-ready');

  // 7b. Publish the workflow run manager on `globalThis.__slicc_workflows`
  //     so the `workflow` shell command + the cone resolve it the same way
  //     they resolve `__slicc_agent`. Wired here (after `lickManager`) so
  //     `orchestrator`, `processManager`, `sharedFs`, and `lickManager` are
  //     all in scope.
  if (sharedFs) {
    publishWorkflowRunManagerForHost({ orchestrator, processManager, lickManager, sharedFs });
  }

  // 8. Expose lickManager on globalThis for the `crontask` / `webhook`
  //    shell commands. globalThis is identical in worker + page.
  kernelHostGlobals().__slicc_lickManager = lickManager;
  publishGelatiere(orchestrator, lickManager, sharedFs, log);
  const memoryHealthStop = publishMemoryCuration(sharedFs, log);

  // 8a-pre. browser.websocket subscriber registry. The registry owns
  //    the resolved sink dispatchers + the page-side CDP bridge so
  //    `browser.websocket` is end-to-end functional in both floats
  //    (WebSocket CDP standalone, chrome.debugger extension). The
  //    realm-host resolves `globalThis.__slicc_wsSubscribers` at
  //    `wsObserve`/`wsUpdate`/etc. call time. `unregisterScoop`
  //    auto-cleans up subscribers via `dropForScoop`.
  const { wsBridge, wsRegistry } = await buildWsSubscriberRegistry({
    browser,
    lickManager,
    orchestrator,
    sharedFs,
    log,
  });
  kernelHostGlobals().__slicc_wsSubscribers = wsRegistry;

  // 8a. /licks-ws bridge to the node-server. Only `node-rest` floats have a
  //     local node-server peer; extension-delegate / extension-direct route
  //     licks through the tray worker instead (see lick-ws-bridge.ts).
  const lickWsBridgeStop: (() => void) | null = shouldStartLickWsBridge(capabilityBroker.adapter)
    ? await startLickWsBridgeForHost(lickManager, log, config.localLickWsUrl ?? null, sharedFs)
    : null;

  // 8b. CDP-level NavigationWatcher. `startNavigationWatcherForHost` self-skips
  //     when the CDP transport is the thin extension's `chrome.debugger` Port
  //     bridge (`transport.isExtensionBridge`) — the live float signal — so no
  //     outer gate is needed here.
  const navigationWatcherStop: (() => Promise<void>) | null = startNavigationWatcherForHost(
    browser,
    lickManager,
    log,
    config.appPageUrl
  );

  // 9. Retry config-owned host mounts, restore persisted mounts, then jshd
  //    units. MUST run AFTER setEventHandler so the `session-reload` lick
  //    routes through the installed handler. Both complete before
  //    first-turn readiness. Host folders were already applied inside
  //    orchestrator.init; this pass retries a fetch that failed early.
  await restoreMountsThenJshd(sharedFs, processManager, lickManager, log, progress, orchestrator);

  // 10. Cone bootstrap.
  if (!skipConeBootstrap) {
    await bootstrapCone(orchestrator);
  }
  progress('cone-bootstrapped');

  // 10b. Reload recovery (see `recoverInterruptedWorkForHost`). Not awaited.
  void recoverInterruptedWorkForHost(orchestrator, lickManager, log);

  // 11. Upgrade detection. Must run after cone bootstrap so an upgrade
  //     lick has a routable target.
  if (sharedFs) {
    scheduleUpgradeDetection(lickManager, log);
  }

  // 12. BshWatchdog start.
  let bshWatchdogStop: (() => void) | null = null;
  let scriptCatalogDispose: (() => void) | null = null;
  if (sharedFs) {
    ({ bshWatchdogStop, scriptCatalogDispose } = await startBshWatchdogForHost(
      sharedFs,
      browser,
      log
    ));
  }

  // 13. Sync-fs bridge responder — the kernel-worker endpoint for the realm
  //     sync XHR → controlling SW → this responder → the token's own ctx.fs.
  //     Idle unless a realm has an enabled bridge (a token in its init), so
  //     it is safe to install whenever a shared VFS exists.
  let syncFsResponderDispose: (() => void) | null = null;
  if (sharedFs && config.syncFsChannelNonce) {
    // Named with the per-session nonce so realm workers can't join the channel
    // to steal a capability token or spoof responses (see sync-fs-wire.ts).
    syncFsResponderDispose = installSyncFsResponder({ nonce: config.syncFsChannelNonce }).dispose;
  }

  let disposed = false;
  return {
    orchestrator,
    browser,
    bridge,
    lickManager,
    sharedFs: sharedFs ?? null,
    processManager,
    capabilityBroker,
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      await disposeKernelHost({
        unsubLeader,
        unsubFollower,
        bshWatchdogStop,
        memoryHealthStop,
        scriptCatalogDispose,
        lickWsBridgeStop,
        navigationWatcherStop,
        syncFsResponderDispose,
        sharedFs,
        wsRegistry,
        wsBridge,
        processManager,
        lickManager,
        browser,
        log,
      });
    },
  };
}

/**
 * Run the kernel host's teardown. Extracted from `createKernelHost`'s
 * `dispose()` body — same order, same best-effort error handling. The caller
 * owns the idempotency guard (`disposed` flag); this does the work once.
 */
async function disposeKernelHost(h: {
  unsubLeader: (() => void) | null | undefined;
  unsubFollower: (() => void) | null | undefined;
  bshWatchdogStop: (() => void) | null;
  memoryHealthStop: (() => void) | null;
  scriptCatalogDispose: (() => void) | null;
  lickWsBridgeStop: (() => void) | null;
  navigationWatcherStop: (() => Promise<void>) | null;
  syncFsResponderDispose: (() => void) | null;
  sharedFs: VirtualFS | null | undefined;
  wsRegistry: { dispose(): void };
  wsBridge: { dispose(): void };
  processManager: ProcessManager;
  lickManager: LickManager;
  browser: BrowserAPI;
  log: KernelHostLogger;
}): Promise<void> {
  const { sharedFs, wsRegistry, wsBridge, processManager, lickManager, browser, log } = h;
  h.unsubLeader?.();
  h.unsubFollower?.();
  h.bshWatchdogStop?.();
  h.memoryHealthStop?.();
  h.scriptCatalogDispose?.();
  h.lickWsBridgeStop?.();
  h.syncFsResponderDispose?.();
  // Tear down the NavigationWatcher's CDP subscriptions so a
  // new-session reload doesn't leave a stray observer attached to
  // every page target.
  if (h.navigationWatcherStop) {
    try {
      await h.navigationWatcherStop();
    } catch (err) {
      log.warn('NavigationWatcher.stop() failed', err);
    }
  }
  // Tear down /proc. Best-effort: a missing entry (sharedFs
  // unavailable at boot, or mountInternal failed) throws ENOENT
  // we swallow.
  if (sharedFs) {
    try {
      await sharedFs.unmountInternal('/proc');
    } catch {
      /* not mounted */
    }
  }
  // Tear down the browser.websocket subscriber registry. Drops
  // the page-side bridge's binding-called listener so we don't
  // keep delivering frames after the host is gone.
  try {
    wsRegistry.dispose();
  } catch (err) {
    log.warn('WsSubscriberRegistry.dispose() failed', err);
  }
  try {
    wsBridge.dispose();
  } catch (err) {
    log.warn('CdpWsPageBridge.dispose() failed', err);
  }
  releaseHostGlobals({ processManager, lickManager, browser, wsRegistry });
}

/**
 * Clear the kernel-host globals (`__slicc_pm`, `__slicc_lickManager`)
 * iff they still point at the supplied references. A second host
 * that booted while we were running would have replaced them, and
 * tearing down our own ref would re-orphan that host's surface for
 * shell-script callers (`__slicc_pm` is the fallback for `ps` /
 * `kill` / `crontask` / `webhook`).
 *
 * Exported for tests; production callers go through `dispose()`.
 */
export function releaseHostGlobals(refs: {
  processManager: ProcessManager;
  lickManager: LickManager;
  browser?: BrowserAPI;
  wsRegistry?: unknown;
}): void {
  const g = kernelHostGlobals();
  if (g.__slicc_pm === refs.processManager) {
    delete g.__slicc_pm;
    registerProviderEnvSeeder(null);
  }
  if (g.__slicc_lickManager === refs.lickManager) delete g.__slicc_lickManager;
  if (refs.browser && g.__slicc_browser === refs.browser) delete g.__slicc_browser;
  if (refs.wsRegistry && g.__slicc_wsSubscribers === refs.wsRegistry) {
    delete g.__slicc_wsSubscribers;
  }
  // Release the workflow run manager so we don't leak a manager closed over a
  // disposed orchestrator / lickManager. Symmetric with the globals above; the
  // workflow manager has no shell-script fallback (unlike `__slicc_pm`), so an
  // unconditional clear is safe — a second host re-publishes its own on boot.
  delete g[WORKFLOW_MANAGER_GLOBAL_KEY];
}
