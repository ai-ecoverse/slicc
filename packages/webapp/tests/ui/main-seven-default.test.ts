/**
 * `ui/main.ts` sends a new browser on www to seven (`seven-default`) right
 * after `stepAsideForSeven`, before it installs anything, reads the flags the
 * usual way (`setupFeatureFlagsForPage`, whose refresh writes the flag
 * cache), registers a service worker or boots a float. Every boot step main
 * imports is mocked; `six-step-aside.ts` and `seven-default.ts` run for real
 * over stubbed browser globals.
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const boot = vi.hoisted(() => ({
  setupPreloadErrorReload: vi.fn(),
  setupFeatureFlagsForPage: vi.fn(() => 'standalone'),
  setupSixUpgradeStop: vi.fn(async () => false),
  setupSwRegistration: vi.fn(async () => 'reload-pending'),
}));

vi.mock('../../src/core/index.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../../src/core/runtime-env.js', () => ({
  hasChromeRuntimeConnect: () => false,
  isExtensionRealm: () => false,
}));
vi.mock('../../src/kernel/telemetry.js', () => ({ initTelemetry: vi.fn(async () => {}) }));
vi.mock('../../src/providers/index.js', () => ({ registerProviders: vi.fn(async () => {}) }));
vi.mock('../../src/shell/proxied-fetch.js', () => ({
  assertLocalBridgeAcceptsToken: vi.fn(async () => {}),
  setBridgeToken: vi.fn(),
  setLocalApiBaseUrl: vi.fn(),
}));
vi.mock('../../src/ui/boot/bridge-launch-params.js', () => ({
  parseBridgeLaunchParams: () => null,
}));
vi.mock('../../src/ui/boot/setup-extension-fetch-delegate.js', () => ({
  installExtensionFetchDelegate: vi.fn(),
}));
vi.mock('../../src/ui/boot/setup-feature-flags.js', () => ({
  setupFeatureFlagsForPage: boot.setupFeatureFlagsForPage,
}));
vi.mock('../../src/ui/boot/setup-freeze-watchdog.js', () => ({ startFreezeWatchdog: vi.fn() }));
vi.mock('../../src/ui/boot/setup-nuke-reload-listener.js', () => ({
  setupNukeReloadListener: vi.fn(),
}));
vi.mock('../../src/ui/boot/setup-preload-error-reload.js', () => ({
  setupPreloadErrorReload: boot.setupPreloadErrorReload,
}));
vi.mock('../../src/ui/boot/setup-six-upgrade-stop.js', () => ({
  setupSixUpgradeStop: boot.setupSixUpgradeStop,
}));
vi.mock('../../src/ui/boot/setup-standalone-prelude.js', () => ({
  parseExtensionLeaderParams: () => null,
}));
vi.mock('../../src/ui/boot/setup-storage-persistence.js', () => ({
  setupStoragePersistence: vi.fn(),
}));
vi.mock('../../src/ui/boot/setup-sw-registration.js', () => ({
  setupSwRegistration: boot.setupSwRegistration,
}));
vi.mock('../../src/ui/provider-settings.js', () => ({ applyProviderDefaults: vi.fn() }));
vi.mock('../../src/ui/tray-leader-fatal.js', () => ({ releaseTrayLeaderOnFatalBoot: vi.fn() }));

const WWW = 'https://www.sliccy.ai';
/**
 * A cached `/api/flags` answer that says on: the flag's reading in a browser
 * once the final release turns the bundle on, so these tests hold either way.
 */
const READING_ON = {
  'slicc_feature_flags_remote:standalone': JSON.stringify({ 'seven-default': 'on' }),
};

function memoryStorage(seed: Record<string, string>) {
  const values = new Map(Object.entries(seed));
  const writes: string[] = [];
  return {
    writes,
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => {
      writes.push(key);
      values.set(key, value);
    },
    removeItem: (key: string) => {
      writes.push(key);
      values.delete(key);
    },
    key: (index: number) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
}

/** Stub a browser on `href` and run `main.ts`; resolves once boot stopped one way or the other. */
async function bootMain(
  href: string,
  opts: {
    keys?: Record<string, string>;
    opfs?: string[];
    flags?: Record<string, string>;
  } = {}
) {
  const url = new URL(href);
  const replace = vi.fn();
  const storage = memoryStorage({ ...READING_ON, ...opts.keys });
  vi.stubGlobal('window', {
    location: { href, origin: url.origin, search: url.search, hash: url.hash, replace },
    localStorage: storage,
    addEventListener: vi.fn(),
  });
  vi.stubGlobal('localStorage', storage);
  vi.stubGlobal('document', { getElementById: () => ({}) });
  const dirs = new Set(opts.opfs ?? []);
  const getDirectoryHandle = vi.fn(async (name: string) => {
    if (dirs.has(name)) return { kind: 'directory', name };
    throw new DOMException('Not found', 'NotFoundError');
  });
  vi.stubGlobal('navigator', { storage: { getDirectory: async () => ({ getDirectoryHandle }) } });
  vi.stubGlobal('indexedDB', new IDBFactory());
  const fetchImpl = vi.fn(
    async () =>
      new Response(
        JSON.stringify({ float: 'standalone', flags: opts.flags ?? { 'seven-default': 'on' } })
      )
  );
  vi.stubGlobal('fetch', fetchImpl);
  vi.resetModules();
  await import('../../src/ui/main.js');
  await vi.waitFor(() => {
    if (replace.mock.calls.length === 0 && boot.setupSwRegistration.mock.calls.length === 0) {
      throw new Error('main() is still booting');
    }
  });
  return { replace, storage, fetchImpl, getDirectoryHandle };
}

beforeEach(() => {
  for (const fn of Object.values(boot)) fn.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('ui/main.ts seven-default boot', () => {
  it('sends a new browser on www to /7/ before any other boot step runs', async () => {
    const { replace, storage } = await bootMain(`${WWW}/?prompt=hi#frag`);
    expect(replace).toHaveBeenCalledExactlyOnceWith('/7/?prompt=hi#frag');
    expect(boot.setupPreloadErrorReload).not.toHaveBeenCalled();
    expect(boot.setupFeatureFlagsForPage).not.toHaveBeenCalled();
    expect(boot.setupSixUpgradeStop).not.toHaveBeenCalled();
    expect(boot.setupSwRegistration).not.toHaveBeenCalled();
    expect(storage.writes).toEqual([]);
  });

  it('boots six for a browser with a six profile', async () => {
    const { replace, fetchImpl } = await bootMain(`${WWW}/`, { opfs: ['slicc-fs'] });
    expect(replace).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(boot.setupFeatureFlagsForPage).toHaveBeenCalledOnce();
    expect(boot.setupSwRegistration).toHaveBeenCalledOnce();
  });

  it('boots six for a new browser when the flag is off', async () => {
    const { replace } = await bootMain(`${WWW}/`, { flags: { 'seven-default': 'off' } });
    expect(replace).not.toHaveBeenCalled();
    expect(boot.setupSwRegistration).toHaveBeenCalledOnce();
  });

  it('boots six for a follower link in a new browser', async () => {
    const { replace, getDirectoryHandle } = await bootMain(`${WWW}/join/tok-123`);
    expect(replace).not.toHaveBeenCalled();
    expect(getDirectoryHandle).not.toHaveBeenCalled();
    expect(boot.setupSwRegistration).toHaveBeenCalledOnce();
  });

  it('still hands an upgraded browser to /os/ first', async () => {
    const { replace, fetchImpl } = await bootMain(`${WWW}/`, {
      keys: { 'slicc-os.six': 'upgraded' },
    });
    expect(replace).toHaveBeenCalledExactlyOnceWith('/os/');
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('ui/main.ts seven-default wiring', () => {
  const here = dirname(fileURLToPath(import.meta.url));
  const main = readFileSync(join(here, '..', '..', 'src', 'ui', 'main.ts'), 'utf8');
  const at = main.search(/^ {2}if \(await goToSevenIfNewBrowser\(window\)\) return;$/m);

  it('runs right after the step-aside, before everything else in main()', () => {
    const stepAside = main.search(/^ {2}if \(stepAsideForSeven\(window\)\) return;$/m);
    expect(stepAside).toBeGreaterThan(main.indexOf('async function main()'));
    expect(at).toBeGreaterThan(stepAside);
    for (const later of [
      'setupPreloadErrorReload();',
      'setupFeatureFlagsForPage({',
      'await setupSwRegistration(',
      'bootFollowerFloat(app',
      'mountConnectSurface(app',
      'bootLeaderFloat(app',
      'mountWcUiPreview(app',
    ]) {
      const idx = main.indexOf(later);
      expect(idx, later).toBeGreaterThan(-1);
      expect(at, later).toBeLessThan(idx);
    }
  });
});
