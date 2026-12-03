/**
 * `seven-default.ts` — new browsers on www go to seven (SLICC 7 upgrade
 * plan, W1 item 1). On the hosted origin, a browser with no six profile
 * replaces six's page with seven's BIOS at `/7/`, keeping the query and the
 * fragment. Runs in `main.ts` right after `stepAsideForSeven`, before
 * anything six writes (the flag cache, the service workers, the kernel):
 * a redirected browser must leave without a six key, or its next visit would
 * count as a six profile.
 *
 * "No six profile" is all three of: no six VFS directory in OPFS
 * (`/slicc-fs`, and the global VFS `/slicc-fs-global`), no six IndexedDB
 * database (`slicc-fs`, the legacy VFS, and the stores six opens), and no
 * localStorage key six writes. Flag settings (`slicc_feature_flags`, the
 * cached `/api/flags` answers) aren't a profile: they're how QA turns the
 * flag on in a fresh browser. The check reads only: it never opens an
 * IndexedDB database (`open` creates one), never asks OPFS for a directory
 * with `create: true`, and never writes a key. When a store can't be read
 * (`indexedDB.databases()` missing, OPFS refused, storage blocked), it can't
 * show the profile is absent, so the browser stays on six.
 *
 * Not redirected: tray links (`/join/…`, `/controller/…`, `/tray/…`,
 * `?tray=`), Electron (`/electron`, `?runtime=electron-overlay`), Cherry
 * (`?cherry`), cloud (`?runtime=hosted-leader` leaders and the dashboard's
 * `?connect=1` login), six launchers (`?bridge`, `?bridgeToken`, `?role`,
 * the extension's `?slicc=leader&ext=…`), an explicit `?six`, and every
 * other origin (the extension's own pages, localhost, staging).
 *
 * Behind the `seven-default` flag. The check reads it after
 * `initFeatureFlagsFromRemoteCache`, as boot does: a local override (while
 * the flag is user-toggleable), then the cached `/api/flags` answer, then the
 * bundled default. A new browser usually has no cached answer, so when that
 * reading says on, the check also reads `/api/flags` once itself, without
 * caching it: the worker's "off" is the kill switch, and it has to reach a
 * browser with no cache. When the reading says off, the check stops there
 * and doesn't wait on the network, so while the flag is dark a new browser
 * boots six without an extra round trip. The worker's "on" then reaches a
 * browser only through the cache six's own boot writes, on a later load;
 * turning the redirect on is the bundle's job, in the final release. The
 * read happens only after the profile check said "new", so a six profile
 * never waits for it either. When it fails or takes longer than
 * {@link SEVEN_DEFAULT_FLAGS_TIMEOUT_MS}, the reading before it stands.
 */

import {
  BRIDGE_ROLE_QUERY_PARAM,
  BRIDGE_TOKEN_QUERY_PARAM,
  BRIDGE_WS_QUERY_PARAM,
  ELECTRON_OVERLAY_APP_PATH,
  LEADER_EXT_ID_QUERY_NAME,
  SLICC_HOSTED_ORIGIN,
  TRAY_QUERY_PARAM,
} from '@slicc/shared-ts';
import { LEADER_RUNTIME_QUERY_NAME } from '../../base/leader-runtime-query.js';
import { isFeatureEnabled, updateCentralFlagValues } from '../../core/feature-flags.js';
import { initFeatureFlagsFromRemoteCache } from '../../core/feature-flags-cache.js';
import { fetchCentralFeatureFlags } from '../../core/feature-flags-remote.js';

/** Seven's BIOS on www; it installs seven, or moves a six profile in place. */
export const SEVEN_BIOS_URL_PATH = '/7/';
/** `?six` keeps a new browser on six. */
export const SIX_QUERY_PARAM = 'six';
/** How long a new browser waits for `/api/flags` before the cache or the bundled default decides. */
export const SEVEN_DEFAULT_FLAGS_TIMEOUT_MS = 2_000;
/** How long the OPFS and IndexedDB reads may take before the profile counts as unknown. */
export const SIX_PROFILE_PROBE_TIMEOUT_MS = 1_000;

/**
 * Six's VFS directories at the OPFS root: the kernel VFS
 * (`VirtualFS.create({ dbName: 'slicc-fs' })`, `scoops/orchestrator.ts`) and
 * the global VFS (`GLOBAL_FS_DB_NAME`, `fs/global-db.ts`).
 */
export const SIX_OPFS_DIRECTORIES: readonly string[] = ['slicc-fs', 'slicc-fs-global'];

/**
 * IndexedDB databases six creates: `slicc-fs` (the LightningFS VFS before
 * OPFS, `slicc-fs-cleanup-command.ts`), then the stores six opens today.
 * Seven's own databases (`slicc-os`, `slicc-follow`) are not here.
 */
export const SIX_INDEXED_DB_NAMES: readonly string[] = [
  'slicc-fs',
  'slicc-groups',
  'slicc-work-units',
  'agent-sessions',
  'browser-coding-agent',
  'slicc-mount-table',
  'slicc-mount-cache',
  'slicc-pending-mount',
  'slicc-realm-ca',
];

/**
 * localStorage keys six writes on www. Exact names: seven shares the origin
 * and writes `slicc-os.*`, `slicc-ui.*`, `slicc-bios.*`, `slicc-agent.*`,
 * `slicc-pair` and others, so a `slicc` prefix would count seven as six.
 * `slicc-os.six` is seven's upgrade marker, handled by `six-step-aside.ts`.
 * The flag keys (`slicc_feature_flags`, `slicc_feature_flags_remote:<float>`)
 * are left out on purpose; see the header.
 */
export const SIX_LOCAL_STORAGE_KEYS: readonly string[] = [
  // Providers, models and settings.
  'slicc_accounts',
  'slicc_oauth_extra_domains',
  'selected-model',
  'slicc_locked_effort_level',
  'slicc_cloud_managed',
  'slicc_model_catalog',
  'slicc_cloud_model_catalog',
  'slicc_show_timestamps',
  'slicc_discovery_enabled',
  'slicc_idle_compaction_minutes',
  'slicc_idle_compaction_min_tokens',
  'slicc_ort_num_threads',
  'slicc_camera_device',
  'slicc_microphone_device',
  'slicc_monitor_collapsed',
  'slicc-composer:mic-device',
  'soundscape-enabled',
  'telemetry-disabled',
  'aa_api_key',
  // Tray.
  'slicc.trayJoinUrl',
  'slicc.trayWorkerBaseUrl',
  'slicc.leaderTrayStatus',
  'slicc.followerTrayStatus',
  'slicc.leaderTrayFollowers',
  'slicc.leaderSprinkleInstances',
  'leader-tray-session',
  // Layout, theme and sprinkles.
  'slicc-theme',
  'slicc-themes',
  'slicc-active-theme',
  'slicc-theme-pair',
  'slicc-open-sprinkles',
  'slicc-known-sprinkles',
  'slicc-autoopened-once',
  'slicc-sprinkle-routes',
  'slicc-sprinkle-icons',
  'slicc-seven-upgrade-banner-dismissed',
  // Boot ledgers.
  'slicc:welcome-flow-fired',
  'slicc:last-seen-version',
  'slicc:stale-asset-reloaded-at',
  'slicc:stale-asset-replay',
  // The cloud dashboard (`/cloud`).
  'cloud-ims-token',
  'cloud-ims-token-exp',
  'slicc_cloud_adobe_optout',
];

/** Prefixes of the keys six writes one per layout, sprinkle or day. */
export const SIX_LOCAL_STORAGE_KEY_PREFIXES: readonly string[] = [
  'slicc-dock-tree:',
  'slicc-panel-layout:',
  'slicc-sprinkle-state:',
  'slicc:adobe-daily-uuid:',
];

const SIX_KEYS = new Set(SIX_LOCAL_STORAGE_KEYS);
const SIX_DATABASES = new Set(SIX_INDEXED_DB_NAMES);
/** Path segments of six's tray pages: follower joins, controllers, leader sessions. */
const TRAY_PATH_SEGMENTS = new Set(['join', 'controller', 'tray']);
const ELECTRON_PATH_SEGMENT = ELECTRON_OVERLAY_APP_PATH.slice(1);
/** Paths that are seven's on www; six never sends a page there from them. */
const SEVEN_PATH_SEGMENTS = new Set(['7', 'os']);
/** Query params six's launchers put on the URL: CLI, Sliccstart and the extension. */
const LAUNCHER_QUERY_PARAMS = [
  BRIDGE_WS_QUERY_PARAM,
  BRIDGE_TOKEN_QUERY_PARAM,
  BRIDGE_ROLE_QUERY_PARAM,
  LEADER_RUNTIME_QUERY_NAME,
  LEADER_EXT_ID_QUERY_NAME,
];

/** Why a page is never sent to seven. */
export type SevenDefaultExemption =
  | 'not-hosted'
  | 'six'
  | 'seven'
  | 'tray'
  | 'electron'
  | 'cherry'
  | 'cloud'
  | 'launcher';

/** Why a URL stays on six whatever the profile, or null when it may go to seven. */
export function sevenDefaultExemption(href: string): SevenDefaultExemption | null {
  let url: URL;
  try {
    url = new URL(href);
  } catch {
    return 'not-hosted';
  }
  if (url.origin !== SLICC_HOSTED_ORIGIN) return 'not-hosted';
  const params = url.searchParams;
  if (params.has(SIX_QUERY_PARAM)) return 'six';
  const segments = url.pathname.split('/').filter(Boolean);
  if (SEVEN_PATH_SEGMENTS.has(segments[0] ?? '')) return 'seven';
  if (params.has(TRAY_QUERY_PARAM) || segments.some((s) => TRAY_PATH_SEGMENTS.has(s))) {
    return 'tray';
  }
  const runtime = params.get('runtime');
  if (segments[0] === ELECTRON_PATH_SEGMENT || runtime === 'electron-overlay') return 'electron';
  if (params.has('cherry')) return 'cherry';
  if (runtime !== null || params.has('connect')) return 'cloud';
  if (LAUNCHER_QUERY_PARAMS.some((name) => params.has(name))) return 'launcher';
  return null;
}

/** Whether `key` is one six writes. */
export function isSixLocalStorageKey(key: string): boolean {
  return SIX_KEYS.has(key) || SIX_LOCAL_STORAGE_KEY_PREFIXES.some((p) => key.startsWith(p));
}

/**
 * The localStorage surface the check reads. `setItem` is only here because
 * the flag cache's reader takes a read-write store; the check never calls it.
 */
export interface SevenDefaultStorage {
  readonly length: number;
  key(index: number): string | null;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** The OPFS root surface the check reads. `getDirectoryHandle` is never given options. */
export interface SixOpfsRoot {
  getDirectoryHandle(name: string): Promise<unknown>;
}

export interface SevenDefaultWindow {
  location: {
    href: string;
    origin: string;
    search: string;
    hash: string;
    replace(url: string): void;
  };
  readonly localStorage?: SevenDefaultStorage | null;
}

/** The stores and the network, injectable for tests. */
export interface SevenDefaultDeps {
  /** `navigator.storage.getDirectory`, or null where OPFS doesn't exist. */
  opfsRoot: (() => Promise<SixOpfsRoot>) | null;
  /** `indexedDB.databases`, or null where it doesn't exist. */
  indexedDbDatabases: (() => Promise<readonly { name?: string }[]>) | null;
  fetchImpl: typeof fetch;
  flagsTimeoutMs?: number;
  probeTimeoutMs?: number;
}

/** True: a six key. False: none. Null: storage can't be read. */
export function hasSixLocalStorage(win: SevenDefaultWindow): boolean | null {
  try {
    const storage = win.localStorage;
    if (!storage) return null;
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key !== null && isSixLocalStorageKey(key)) return true;
    }
    return false;
  } catch {
    return null;
  }
}

async function hasSixOpfsDirectory(root: SixOpfsRoot): Promise<boolean> {
  for (const name of SIX_OPFS_DIRECTORIES) {
    try {
      // No options: a missing directory rejects with NotFoundError instead of being created.
      await root.getDirectoryHandle(name);
      return true;
    } catch (err) {
      // A file by that name isn't six's VFS; anything else means OPFS can't answer.
      const errName = (err as { name?: unknown } | null)?.name;
      if (errName !== 'NotFoundError' && errName !== 'TypeMismatchError') throw err;
    }
  }
  return false;
}

async function readSixStores(deps: SevenDefaultDeps): Promise<boolean | null> {
  // Without `databases()` the only way to see `slicc-fs` is `open`, which creates it.
  if (!deps.opfsRoot || !deps.indexedDbDatabases) return null;
  try {
    const [inOpfs, databases] = await Promise.all([
      deps.opfsRoot().then(hasSixOpfsDirectory),
      deps.indexedDbDatabases(),
    ]);
    return inOpfs || databases.some((db) => db.name !== undefined && SIX_DATABASES.has(db.name));
  } catch {
    return null;
  }
}

/** True: six's OPFS or IndexedDB stores exist. False: none. Null: they can't be read in time. */
export async function hasSixStores(deps: SevenDefaultDeps): Promise<boolean | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), deps.probeTimeoutMs ?? SIX_PROFILE_PROBE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([readSixStores(deps), timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Read `seven-default` for a new browser. Boot hasn't read the flags yet
 * (`setupFeatureFlagsForPage` runs after this check and reads them again), so
 * this does what that step does for the `standalone` float, the float every
 * page this check redirects boots as: it adopts the cached `/api/flags`
 * answer. Only when the flag is on after that does it read `/api/flags`
 * itself, so the worker's "off" can still stop the redirect. The fresh
 * answer isn't cached (no write before the redirect), and when it doesn't
 * come the reading before it stands.
 */
export async function isSevenDefaultOn(
  win: SevenDefaultWindow,
  deps: SevenDefaultDeps
): Promise<boolean> {
  initFeatureFlagsFromRemoteCache('standalone', win.localStorage ?? null);
  if (!isFeatureEnabled('seven-default')) return false;
  const url = new URL('/api/flags', win.location.origin);
  url.searchParams.set('float', 'standalone');
  const central = await fetchCentralFeatureFlags(
    url.toString(),
    deps.fetchImpl,
    deps.flagsTimeoutMs ?? SEVEN_DEFAULT_FLAGS_TIMEOUT_MS
  );
  if (central) updateCentralFlagValues('standalone', central);
  return isFeatureEnabled('seven-default');
}

/**
 * `/7/` with the page's query and fragment. Not the path: seven's BIOS is the
 * one page at `/7/`, and a six route under it (`/7/some/route`) is a missing
 * BIOS file, not a page. The sliccy-ai worker does the same for `/7?x` and
 * `/os/…` documents.
 */
export function sevenUrlFor(
  location: Pick<SevenDefaultWindow['location'], 'search' | 'hash'>
): string {
  return `${SEVEN_BIOS_URL_PATH}${location.search}${location.hash}`;
}

/** The browser's stores and fetch. */
export function browserSevenDefaultDeps(): SevenDefaultDeps {
  const storageManager = (globalThis as { navigator?: { storage?: StorageManager } }).navigator
    ?.storage;
  const factory = (globalThis as { indexedDB?: IDBFactory }).indexedDB;
  return {
    opfsRoot:
      typeof storageManager?.getDirectory === 'function'
        ? () => storageManager.getDirectory()
        : null,
    indexedDbDatabases: typeof factory?.databases === 'function' ? () => factory.databases() : null,
    fetchImpl: (input, init) => fetch(input, init),
  };
}

/**
 * Send a new browser on www to `/7/`. Resolves true when the page was
 * replaced; the caller stops booting. Never rejects. The synchronous checks
 * come first, so a page with an exemption or a six key never waits on OPFS,
 * IndexedDB or the network, and `/api/flags` is read only once OPFS and
 * IndexedDB have nothing of six's.
 */
export async function goToSevenIfNewBrowser(
  win: SevenDefaultWindow,
  deps?: SevenDefaultDeps
): Promise<boolean> {
  try {
    if (sevenDefaultExemption(win.location.href) !== null) return false;
    if (hasSixLocalStorage(win) !== false) return false;
    const stores = deps ?? browserSevenDefaultDeps();
    if ((await hasSixStores(stores)) !== false) return false;
    if (!(await isSevenDefaultOn(win, stores))) return false;
    win.location.replace(sevenUrlFor(win.location));
    return true;
  } catch {
    // Whatever went wrong, six boots as it did before this check existed.
    return false;
  }
}
