/**
 * New browsers on www go to seven (SLICC 7 upgrade plan, W1 item 1,
 * `seven-default`): a browser on https://www.sliccy.ai with no six profile
 * replaces the page with `/7/`, keeping the query and the fragment. The
 * check only reads: no IndexedDB `open`, no OPFS `create`, no localStorage
 * write. Wiring into `main.ts` is in `main-seven-default.test.ts`.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from 'vitest';
import {
  coerceFeatureFlagValue,
  FEATURE_FLAG_STORAGE_KEY,
  initFeatureFlags,
  listFlags,
} from '../../../src/core/feature-flags.js';
import { featureFlagsRemoteCacheKey } from '../../../src/core/feature-flags-cache.js';
import {
  browserSevenDefaultDeps,
  goToSevenIfNewBrowser,
  hasSixLocalStorage,
  hasSixStores,
  isSixLocalStorageKey,
  SEVEN_BIOS_URL_PATH,
  type SevenDefaultDeps,
  type SevenDefaultExemption,
  SIX_INDEXED_DB_NAMES,
  SIX_LOCAL_STORAGE_KEY_PREFIXES,
  SIX_LOCAL_STORAGE_KEYS,
  SIX_OPFS_DIRECTORIES,
  sevenDefaultExemption,
  sevenUrlFor,
} from '../../../src/ui/boot/seven-default.js';

const WWW = 'https://www.sliccy.ai';
const definition = listFlags().find((f) => f.id === 'seven-default');
if (!definition) throw new Error('seven-default is not registered');
/** What the bundle alone decides, so these tests hold before and after the final release flips it. */
const BUNDLED_ON = coerceFeatureFlagValue(definition.defaultValue);

interface SpyStorage extends Storage {
  readonly writes: string[];
}

function memoryStorage(seed: Record<string, string> = {}): SpyStorage {
  const values = new Map(Object.entries(seed));
  const writes: string[] = [];
  return {
    writes,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(`set ${key}`);
      values.set(key, String(value));
    },
    removeItem: (key: string) => {
      writes.push(`remove ${key}`);
      values.delete(key);
    },
    clear: () => {
      writes.push('clear');
      values.clear();
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

/** An OPFS root that records every call, and creates what `create: true` asks for, as a real one would. */
class FakeOpfsRoot {
  readonly calls: { name: string; options: unknown }[] = [];
  constructor(readonly entries = new Map<string, 'directory' | 'file'>()) {}
  async getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<unknown> {
    this.calls.push({ name, options });
    if (options?.create && !this.entries.has(name)) this.entries.set(name, 'directory');
    const kind = this.entries.get(name);
    if (kind === 'directory') return { kind, name };
    if (kind === 'file') throw new DOMException('A file, not a directory', 'TypeMismatchError');
    throw new DOMException('Not found', 'NotFoundError');
  }
}

function flagsResponse(flags: Record<string, string>): Response {
  return new Response(JSON.stringify({ float: 'standalone', flags }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

interface Browser {
  win: {
    location: {
      href: string;
      origin: string;
      search: string;
      hash: string;
      replace: Mock<(url: string) => void>;
    };
    localStorage: SpyStorage;
  };
  replace: Mock<(url: string) => void>;
  storage: SpyStorage;
  opfs: FakeOpfsRoot;
  idb: IDBFactory;
  fetchImpl: Mock<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>;
  deps: SevenDefaultDeps;
}

const CACHE_KEY = featureFlagsRemoteCacheKey('standalone');

/**
 * A browser on `href`. `cached` is the cached `/api/flags` answer for the
 * standalone float: on by default, standing in for a reading that says on
 * (as the bundle will after the final release), so the redirect tests hold
 * in both phases. `cached: null` is a browser with no cache, where the
 * bundled default decides.
 */
function browser(
  href = `${WWW}/`,
  opts: {
    keys?: Record<string, string>;
    cached?: Record<string, string> | null;
    opfs?: Record<string, 'directory' | 'file'>;
    flags?: Record<string, string> | Response | 'hang';
  } = {}
): Browser {
  const url = new URL(href);
  const replace = vi.fn<(url: string) => void>();
  const cached = opts.cached === undefined ? { 'seven-default': 'on' } : opts.cached;
  const storage = memoryStorage({
    ...(cached ? { [CACHE_KEY]: JSON.stringify(cached) } : {}),
    ...opts.keys,
  });
  vi.stubGlobal('localStorage', storage);
  const opfs = new FakeOpfsRoot(new Map(Object.entries(opts.opfs ?? {})));
  const idb = new IDBFactory();
  const flags = opts.flags ?? { 'seven-default': 'on' };
  const fetchImpl = vi.fn((_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (flags === 'hang') {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
      });
    }
    return Promise.resolve(flags instanceof Response ? flags : flagsResponse(flags));
  });
  return {
    win: {
      location: { href, origin: url.origin, search: url.search, hash: url.hash, replace },
      localStorage: storage,
    },
    replace,
    storage,
    opfs,
    idb,
    fetchImpl,
    deps: {
      opfsRoot: async () => opfs,
      indexedDbDatabases: () => idb.databases(),
      fetchImpl: fetchImpl as unknown as typeof fetch,
      flagsTimeoutMs: 50,
      probeTimeoutMs: 200,
    },
  };
}

async function createDatabase(idb: IDBFactory, name: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = idb.open(name, 1);
    req.onsuccess = () => {
      req.result.close();
      resolve();
    };
    req.onerror = () => reject(req.error);
  });
}

beforeEach(() => {
  initFeatureFlags('standalone', {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('sevenDefaultExemption', () => {
  it.each([
    `${WWW}/`,
    `${WWW}/?prompt=hello`,
    `${WWW}/#section`,
    `${WWW}/some/spa/route?x=1`,
    `${WWW}/index.html`,
  ])('lets %s go to seven', (href) => {
    expect(sevenDefaultExemption(href)).toBeNull();
  });

  it.each<[string, SevenDefaultExemption]>([
    // Every other origin: the extension, localhost, staging, other hosts.
    ['chrome-extension://akjjllgokmbgpbdbmafpiefnhidlmbgf/index.html', 'not-hosted'],
    ['http://localhost:5710/', 'not-hosted'],
    ['http://localhost:8787/', 'not-hosted'],
    ['https://slicc-tray-hub-staging.minivelos.workers.dev/', 'not-hosted'],
    ['https://sliccy.ai/', 'not-hosted'],
    ['http://www.sliccy.ai/', 'not-hosted'],
    ['https://seven.sliccy.ai/', 'not-hosted'],
    ['not a url', 'not-hosted'],
    // An explicit ?six, whatever its value or route.
    [`${WWW}/?six`, 'six'],
    [`${WWW}/?six=1`, 'six'],
    [`${WWW}/?prompt=hi&six`, 'six'],
    // Seven's own paths: never send a page to /7/ from there.
    [`${WWW}/7/`, 'seven'],
    [`${WWW}/7/installer.js`, 'seven'],
    [`${WWW}/os/`, 'seven'],
    // Tray links: follower joins, controllers, leader sessions, ?tray= (join and lead).
    [`${WWW}/join/tok-123`, 'tray'],
    [`${WWW}/join/tok-123/extra`, 'tray'],
    [`${WWW}/controller/tok-123`, 'tray'],
    [`${WWW}/tray/tray-1`, 'tray'],
    [`${WWW}/?tray=${encodeURIComponent(`${WWW}/join/tok-123`)}`, 'tray'],
    [`${WWW}/?tray=${encodeURIComponent(WWW)}`, 'tray'],
    // Electron.
    [`${WWW}/electron`, 'electron'],
    [`${WWW}/electron/`, 'electron'],
    [`${WWW}/?runtime=electron-overlay`, 'electron'],
    // Cherry, including the extension's side panel embed.
    [`${WWW}/?cherry=1`, 'cherry'],
    [`${WWW}/?cherry=1&ui-only=1`, 'cherry'],
    // Cloud: cloud-core's headless leaders and the dashboard's provider login.
    [`${WWW}/?runtime=hosted-leader`, 'cloud'],
    [`${WWW}/?runtime=hosted-leader&prompt=go`, 'cloud'],
    [`${WWW}/?connect=1`, 'cloud'],
    // Six's launchers: the CLI and Sliccstart's thin bridge, the extension's leader tab.
    [`${WWW}/?bridge=${encodeURIComponent('ws://localhost:5710/cdp')}&bridgeToken=t`, 'launcher'],
    [`${WWW}/?bridgeToken=t`, 'launcher'],
    [`${WWW}/?role=leader`, 'launcher'],
    [`${WWW}/?slicc=leader&ext=akjjllgokmbgpbdbmafpiefnhidlmbgf`, 'launcher'],
  ])('keeps %s on six (%s)', (href, reason) => {
    expect(sevenDefaultExemption(href)).toBe(reason);
  });
});

describe("six's localStorage keys", () => {
  it('counts every key and prefix six writes', () => {
    for (const key of SIX_LOCAL_STORAGE_KEYS) expect(isSixLocalStorageKey(key), key).toBe(true);
    for (const key of [
      'slicc-dock-tree:default',
      'slicc-panel-layout:default',
      'slicc-sprinkle-state:welcome',
      'slicc:adobe-daily-uuid:cone-1',
    ]) {
      expect(isSixLocalStorageKey(key), key).toBe(true);
    }
  });

  it("doesn't count seven's keys, which share the origin", () => {
    for (const key of [
      'slicc-os.six',
      'slicc-os.six-import',
      'slicc-os.tray-hub',
      'slicc-os.layout',
      'slicc-ui.settings',
      'slicc-ui.layout.v2',
      'slicc-bios.tip',
      'slicc-agent.settings',
      'slicc-spectrum.starting',
      'slicc-guest-settings',
      'slicc-pair',
      'slicc-kernel-port',
      'slicc-mcp-oauth:state',
      'remote-browser',
    ]) {
      expect(isSixLocalStorageKey(key), key).toBe(false);
    }
    for (const key of [...SIX_LOCAL_STORAGE_KEYS, ...SIX_LOCAL_STORAGE_KEY_PREFIXES]) {
      expect(key).not.toMatch(/^slicc-(os|ui|bios|agent|spectrum)\./);
    }
  });

  it("doesn't count the flag keys, so QA can turn the flag on in a fresh browser", () => {
    expect(isSixLocalStorageKey(FEATURE_FLAG_STORAGE_KEY)).toBe(false);
    expect(isSixLocalStorageKey(featureFlagsRemoteCacheKey('standalone'))).toBe(false);
  });

  it('reports a key, none, or unreadable storage', () => {
    expect(hasSixLocalStorage(browser(`${WWW}/`, { keys: { slicc_accounts: '[]' } }).win)).toBe(
      true
    );
    expect(hasSixLocalStorage(browser(`${WWW}/`, { keys: { 'slicc-os.six': 'x' } }).win)).toBe(
      false
    );
    expect(hasSixLocalStorage({ location: browser().win.location, localStorage: null })).toBeNull();
    const blocked = {
      location: browser().win.location,
      get localStorage(): Storage {
        throw new DOMException('Blocked', 'SecurityError');
      },
    };
    expect(hasSixLocalStorage(blocked)).toBeNull();
  });
});

describe("six's OPFS and IndexedDB stores", () => {
  it('finds nothing in a new browser', async () => {
    expect(await hasSixStores(browser().deps)).toBe(false);
  });

  it.each(SIX_OPFS_DIRECTORIES)('finds /%s in OPFS', async (name) => {
    const b = browser(`${WWW}/`, { opfs: { [name]: 'directory' } });
    expect(await hasSixStores(b.deps)).toBe(true);
  });

  it("doesn't count a file named slicc-fs, or seven's directories", async () => {
    const b = browser(`${WWW}/`, {
      opfs: { 'slicc-fs': 'file', os: 'directory', 'slicc-v6-upgrade': 'directory' },
    });
    expect(await hasSixStores(b.deps)).toBe(false);
  });

  it.each(SIX_INDEXED_DB_NAMES)('finds the %s IndexedDB database', async (name) => {
    const b = browser();
    await createDatabase(b.idb, name);
    expect(await hasSixStores(b.deps)).toBe(true);
  });

  it("doesn't count seven's IndexedDB databases", async () => {
    const b = browser();
    await createDatabase(b.idb, 'slicc-os');
    await createDatabase(b.idb, 'slicc-follow');
    expect(await hasSixStores(b.deps)).toBe(false);
  });

  it("can't tell without indexedDB.databases(): opening slicc-fs would create it", async () => {
    expect(await hasSixStores({ ...browser().deps, indexedDbDatabases: null })).toBeNull();
  });

  it("can't tell without OPFS, or when OPFS refuses", async () => {
    const b = browser();
    expect(await hasSixStores({ ...b.deps, opfsRoot: null })).toBeNull();
    const refused = async () => {
      throw new DOMException('Private window', 'SecurityError');
    };
    expect(await hasSixStores({ ...b.deps, opfsRoot: refused })).toBeNull();
    const broken = {
      getDirectoryHandle: async () => {
        throw new DOMException('Broken', 'InvalidStateError');
      },
    };
    expect(await hasSixStores({ ...b.deps, opfsRoot: async () => broken })).toBeNull();
  });

  it("can't tell when the stores don't answer in time", async () => {
    const b = browser();
    const hung = () => new Promise<never>(() => {});
    expect(await hasSixStores({ ...b.deps, indexedDbDatabases: hung, probeTimeoutMs: 10 })).toBe(
      null
    );
  });
});

describe('goToSevenIfNewBrowser', () => {
  it.each([
    ['/', '/7/'],
    ['/?prompt=hi', '/7/?prompt=hi'],
    ['/#frag', '/7/#frag'],
    ['/?a=1&b=two%20words#frag', '/7/?a=1&b=two%20words#frag'],
    ['/some/route?q=1#x', '/7/?q=1#x'],
  ])('sends a new browser from %s to %s, keeping the query and fragment', async (path, target) => {
    const b = browser(`${WWW}${path}`);
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(true);
    expect(b.replace).toHaveBeenCalledOnce();
    expect(b.replace).toHaveBeenCalledWith(target);
  });

  it('builds the URL from the location', () => {
    expect(SEVEN_BIOS_URL_PATH).toBe('/7/');
    expect(sevenUrlFor({ search: '', hash: '' })).toBe('/7/');
    expect(sevenUrlFor({ search: '?x=1', hash: '#y' })).toBe('/7/?x=1#y');
  });

  it('creates no storage on the way: no database, no OPFS directory, no key', async () => {
    const b = browser(`${WWW}/?q=1`);
    const open = vi.spyOn(b.idb, 'open');
    const deleteDatabase = vi.spyOn(b.idb, 'deleteDatabase');
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(true);
    expect(open).not.toHaveBeenCalled();
    expect(deleteDatabase).not.toHaveBeenCalled();
    expect(await b.idb.databases()).toEqual([]);
    expect(b.opfs.calls.length).toBeGreaterThan(0);
    for (const call of b.opfs.calls) expect(call.options).toBeUndefined();
    expect([...b.opfs.entries.keys()]).toEqual([]);
    expect(b.storage.writes).toEqual([]);
    expect(b.storage.length).toBe(1);
  });

  it('leaves a browser with a six key on six, without touching OPFS, IndexedDB or the network', async () => {
    for (const key of [
      'slicc_accounts',
      'selected-model',
      'slicc.trayJoinUrl',
      'slicc-dock-tree:default',
    ]) {
      const b = browser(`${WWW}/`, { keys: { [key]: 'x' } });
      const opfsRoot = vi.fn(async () => b.opfs);
      expect(await goToSevenIfNewBrowser(b.win, { ...b.deps, opfsRoot }), key).toBe(false);
      expect(opfsRoot).not.toHaveBeenCalled();
      expect(b.fetchImpl).not.toHaveBeenCalled();
      expect(b.replace).not.toHaveBeenCalled();
    }
  });

  it('leaves a six profile in OPFS or IndexedDB on six, without asking the network', async () => {
    const inOpfs = browser(`${WWW}/`, { opfs: { 'slicc-fs': 'directory' } });
    expect(await goToSevenIfNewBrowser(inOpfs.win, inOpfs.deps)).toBe(false);
    const inIdb = browser();
    await createDatabase(inIdb.idb, 'slicc-fs');
    expect(await goToSevenIfNewBrowser(inIdb.win, inIdb.deps)).toBe(false);
    for (const b of [inOpfs, inIdb]) {
      expect(b.fetchImpl).not.toHaveBeenCalled();
      expect(b.replace).not.toHaveBeenCalled();
    }
  });

  it("leaves a browser on six when a store can't be read", async () => {
    const b = browser();
    expect(await goToSevenIfNewBrowser(b.win, { ...b.deps, indexedDbDatabases: null })).toBe(false);
    expect(await goToSevenIfNewBrowser({ ...b.win, localStorage: null }, b.deps)).toBe(false);
    expect(b.replace).not.toHaveBeenCalled();
  });

  it.each([
    `${WWW}/join/tok-123`,
    `${WWW}/?tray=${encodeURIComponent(`${WWW}/join/tok`)}`,
    `${WWW}/electron`,
    `${WWW}/?cherry=1`,
    `${WWW}/?runtime=hosted-leader`,
    `${WWW}/?connect=1`,
    `${WWW}/?bridge=ws%3A%2F%2Flocalhost%3A5710%2Fcdp&bridgeToken=t`,
    `${WWW}/?slicc=leader&ext=abc`,
    `${WWW}/?six`,
    'http://localhost:5710/',
    'chrome-extension://akjjllgokmbgpbdbmafpiefnhidlmbgf/index.html',
  ])('leaves %s alone even in a new browser', async (href) => {
    const b = browser(href);
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(false);
    expect(b.replace).not.toHaveBeenCalled();
    expect(b.opfs.calls).toEqual([]);
    expect(b.fetchImpl).not.toHaveBeenCalled();
  });

  it('never rejects', async () => {
    const b = browser();
    const throwing = {
      ...b.win,
      location: {
        ...b.win.location,
        replace: () => {
          throw new Error('navigation blocked');
        },
      },
    };
    await expect(goToSevenIfNewBrowser(throwing, b.deps)).resolves.toBe(false);
  });

  it('uses the browser stores by default', async () => {
    const getDirectory = vi.fn(async () => new FakeOpfsRoot());
    const idb = new IDBFactory();
    vi.stubGlobal('navigator', { storage: { getDirectory } });
    vi.stubGlobal('indexedDB', idb);
    const deps = browserSevenDefaultDeps();
    expect(await hasSixStores(deps)).toBe(false);
    expect(getDirectory).toHaveBeenCalledOnce();

    vi.stubGlobal('navigator', {});
    vi.stubGlobal('indexedDB', { open: () => {} });
    const bare = browserSevenDefaultDeps();
    expect(bare.opfsRoot).toBeNull();
    expect(bare.indexedDbDatabases).toBeNull();
  });
});

describe('the seven-default flag', () => {
  it('asks the worker for the standalone float, on the page origin, once the reading says on', async () => {
    const b = browser();
    await goToSevenIfNewBrowser(b.win, b.deps);
    expect(b.fetchImpl).toHaveBeenCalledOnce();
    expect(String(b.fetchImpl.mock.calls[0]?.[0])).toBe(`${WWW}/api/flags?float=standalone`);
  });

  it('goes to seven when the reading and the worker say on', async () => {
    const b = browser(`${WWW}/`, { flags: { 'seven-default': 'on' } });
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(true);
  });

  it("stays on six when the worker says off (the kill switch), and doesn't cache it", async () => {
    const b = browser(`${WWW}/`, { flags: { 'seven-default': 'off' } });
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(false);
    expect(b.replace).not.toHaveBeenCalled();
    expect(b.storage.getItem(CACHE_KEY)).toBe(JSON.stringify({ 'seven-default': 'on' }));
    expect(b.storage.writes).toEqual([]);
  });

  it("uses the bundled default when the worker's fresh answer doesn't name the flag", async () => {
    // The fresh answer replaces the cached one, as every refresh does.
    const b = browser(`${WWW}/`, { flags: { 'experimental-settings': 'on' } });
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(BUNDLED_ON);
  });

  it.each([
    ['answers 503', new Response('down', { status: 503 })],
    ['answers garbage', new Response('not json', { status: 200 })],
    ["doesn't answer in time", 'hang' as const],
  ])('keeps the reading when /api/flags %s', async (_label, flags) => {
    const on = browser(`${WWW}/`, { flags });
    expect(await goToSevenIfNewBrowser(on.win, on.deps)).toBe(true);
    expect(on.storage.writes).toEqual([]);
  });

  it("doesn't ask the worker when the reading says off, so its on doesn't reach this load", async () => {
    const b = browser(`${WWW}/`, {
      cached: { 'seven-default': 'off' },
      flags: { 'seven-default': 'on' },
    });
    expect(await goToSevenIfNewBrowser(b.win, b.deps)).toBe(false);
    expect(b.fetchImpl).not.toHaveBeenCalled();
  });

  it('lets the bundled default decide in a browser with no cache', async () => {
    // Dark (off in the bundle): no redirect and no round trip, whatever the
    // worker says. After the final release (on): the worker can still say off.
    for (const [flags, expected] of [
      [{ 'seven-default': 'on' }, BUNDLED_ON],
      [{ 'seven-default': 'off' }, false],
      [{}, BUNDLED_ON],
      ['hang', BUNDLED_ON],
    ] as const) {
      const b = browser(`${WWW}/`, { cached: null, flags });
      expect(await goToSevenIfNewBrowser(b.win, b.deps), JSON.stringify(flags)).toBe(expected);
      expect(b.fetchImpl.mock.calls.length, JSON.stringify(flags)).toBe(BUNDLED_ON ? 1 : 0);
      expect(b.storage.writes).toEqual([]);
    }
  });

  it('lets a local override decide while the flag is user-toggleable (QA in a fresh browser)', async () => {
    const on = browser(`${WWW}/`, {
      cached: null,
      keys: { [FEATURE_FLAG_STORAGE_KEY]: JSON.stringify({ 'seven-default': 'on' }) },
      flags: { 'seven-default': 'off' },
    });
    expect(await goToSevenIfNewBrowser(on.win, on.deps)).toBe(definition.userToggleable);
    const off = browser(`${WWW}/`, {
      cached: null,
      keys: { [FEATURE_FLAG_STORAGE_KEY]: JSON.stringify({ 'seven-default': 'off' }) },
      flags: { 'seven-default': 'on' },
    });
    expect(await goToSevenIfNewBrowser(off.win, off.deps)).toBe(
      !definition.userToggleable && BUNDLED_ON
    );
  });
});

describe('the names come from six', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const packages = join(here, '..', '..', '..', '..');
  const self = join(packages, 'webapp', 'src', 'ui', 'boot', 'seven-default.ts');
  const roots = [
    join(packages, 'webapp', 'src'),
    join(packages, 'webapp', 'cloud'),
    join(packages, 'webcomponents', 'src'),
    join(packages, 'shared-ts', 'src'),
  ];
  function sources(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (statSync(path).isDirectory()) return sources(path);
      return /\.(ts|js|mjs)$/.test(name) && !/\.(test|stories)\.ts$/.test(name) && path !== self
        ? [readFileSync(path, 'utf8')]
        : [];
    });
  }
  const corpus = roots.flatMap(sources).join('\n');

  it.each([...SIX_LOCAL_STORAGE_KEYS, ...SIX_INDEXED_DB_NAMES, ...SIX_OPFS_DIRECTORIES])(
    "'%s' is a name six's code writes",
    (name) => {
      expect(corpus).toMatch(
        new RegExp(`['"\`]${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`)
      );
    }
  );

  it.each(SIX_LOCAL_STORAGE_KEY_PREFIXES)("'%s' is a key prefix six's code writes", (prefix) => {
    expect(corpus).toMatch(new RegExp(`['\`]${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  });
});
