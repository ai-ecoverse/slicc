import { spawn } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FAKE_LEGACY_NODE_SERVER, FAKE_NODE_SERVER, setup } from '../tests/helpers.mjs';
import { isAlive, readState, terminate } from './gh-io.mjs';
import {
  bootLeader,
  DEFAULT_SLICC_VERSION,
  installNodeServer,
  launchPinnedWebapp,
  main,
  nodeServerHonorsJoinFile,
  pollJoinFile,
  readBootInputs,
  removeCredentialFiles,
  resolveNodeServer,
  resolveSliccVersion,
  waitForWebapp,
  writeCredentialFiles,
} from './start-leader.mjs';

describe('start-leader', () => {
  let t;
  beforeEach(() => {
    t = setup();
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    const state = readState(t.home);
    if (state?.leader) await terminate(state.leader, 500);
    if (state?.uiServer) await terminate(state.uiServer, 500);
    t.teardown();
    vi.restoreAllMocks();
  });

  it('boots the fake node-server, waits for the join file, records state and outputs', async () => {
    t.inputs({
      'node-server': FAKE_NODE_SERVER,
      duration: '5m',
      port: '5799',
      'boot-timeout': '10s',
      'mask-join-url': 'false',
      mounts: `${t.root}:/mnt/root`,
      model: 'anthropic:claude-opus-4-6',
      provider: 'anthropic',
      'provider-api-key': 'sk-test',
      'secrets-env': 'TOKEN=abc\nTOKEN_DOMAINS=api.example',
      'cone-config': '',
    });
    const result = await main({ pollMs: 50 });
    expect(result.joinUrl).toBe('https://www.sliccy.ai/join/fake.tray');
    expect(result.trayId).toBe('fake-tray');
    const state = readState(t.home);
    expect(state.leader).toBe(result.pid);
    expect(isAlive(state.leader)).toBe(true);
    expect(state.port).toBe(5799);
    expect(state.deadline - state.startedAt).toBe(5 * 60_000);
    expect(state.coneConfigPath).toBe(t.coneConfig);
    expect(JSON.parse(readFileSync(t.coneConfig, 'utf8'))).toEqual({
      model: 'anthropic:claude-opus-4-6',
      accounts: [{ providerId: 'anthropic', kind: 'apikey', apiKey: 'sk-test' }],
    });
    expect(readFileSync(state.secretsFile, 'utf8')).toBe('TOKEN=abc\nTOKEN_DOMAINS=api.example\n');
    const out = t.outputs();
    expect(out['join-url']).toBe('https://www.sliccy.ai/join/fake.tray');
    expect(out['tray-id']).toBe('fake-tray');
    expect(out['slicc-version']).toBe('0.0.0-fake');
    expect(out.port).toBe('5799');
    expect(out['state-path']).toBe(join(t.home, 'state.json'));
    // The child saw the hosted argv + mount, the env knobs, and no INPUT_* leak.
    const log = readFileSync(state.logPath, 'utf8');
    expect(log).toContain('"--hosted"');
    expect(log).toContain(`"--mount=${t.root}:/mnt/root"`);
    expect(log).toContain('PORT=5799');
    expect(log).toContain(`SECRETS=${state.secretsFile}`);
    expect(log).toContain('INPUTS=0');
    expect(log).toContain('WORKER= TRAY= BRIDGE_ORIGINS= ');
    expect(log).toContain(`JOIN=${t.joinFile}`);
    expect(state.joinFile).toBe(t.joinFile);
  });

  it('writes the join file under the leader home when no override is set', async () => {
    delete process.env.SLICC_GW_JOIN_FILE;
    t.inputs({
      'node-server': FAKE_NODE_SERVER,
      duration: '1m',
      'boot-timeout': '10s',
      'mask-join-url': 'false',
    });
    const result = await main({ pollMs: 50 });
    const file = join(t.home, 'join.json');
    expect(result.trayId).toBe('fake-tray');
    expect(existsSync(file)).toBe(true);
    const state = readState(t.home);
    expect(state.joinFile).toBe(file);
    expect(readFileSync(state.logPath, 'utf8')).toContain(`JOIN=${file}`);
    removeCredentialFiles(state.secretsFile, state.joinFile);
    expect(existsSync(file)).toBe(false);
  });

  it('boots a node-server that writes only the legacy join file', async () => {
    const legacy = join(t.root, 'legacy-join.json');
    process.env.SLICC_GW_LEGACY_JOIN_FILE = legacy;
    t.inputs({
      'node-server': FAKE_LEGACY_NODE_SERVER,
      duration: '1m',
      'boot-timeout': '10s',
      'mask-join-url': 'false',
    });
    const result = await main({ pollMs: 40 });
    expect(result.trayId).toBe('legacy-tray');
    const state = readState(t.home);
    expect(state.joinFile).toBe(legacy);
    expect(existsSync(join(t.home, 'join.json'))).toBe(false);
    expect(readFileSync(state.logPath, 'utf8')).toContain('per-leader-env=0');
    expect(console.log).toHaveBeenCalledWith(expect.stringContaining(`join=${legacy} (legacy)`));
  });

  it('does not take another lane from the legacy file when both leaders are new', async () => {
    delete process.env.SLICC_GW_JOIN_FILE;
    const legacy = join(t.root, 'legacy-join.json');
    process.env.SLICC_GW_LEGACY_JOIN_FILE = legacy;
    const homeA = join(t.root, 'lane-a');
    const homeB = join(t.root, 'lane-b');
    mkdirSync(homeA, { recursive: true });
    mkdirSync(homeB, { recursive: true });
    const urlA = 'https://www.sliccy.ai/join/lane-a.tray';
    const urlB = 'https://www.sliccy.ai/join/lane-b.tray';
    t.inputs({ duration: '1m', 'boot-timeout': '10s', 'mask-join-url': 'false' });
    const boot = async (home, ownUrl, otherUrl) => {
      writeFileSync(
        legacy,
        JSON.stringify({ joinUrl: otherUrl, trayId: 'other', updatedAt: new Date().toISOString() })
      );
      process.env.FAKE_JOIN_URL = ownUrl;
      return bootLeader({
        home,
        entry: FAKE_NODE_SERVER,
        ...readBootInputs(),
        pollMs: 40,
        maskJoinUrl: false,
      });
    };
    const a = await boot(homeA, urlA, urlB);
    const b = await boot(homeB, urlB, urlA);
    expect(a.joinUrl).toBe(urlA);
    expect(b.joinUrl).toBe(urlB);
    expect(readState(homeA).joinFile).toBe(join(homeA, 'join.json'));
    expect(readState(homeB).joinFile).toBe(join(homeB, 'join.json'));
    await terminate(a.pid, 500);
    await terminate(b.pid, 500);
  });

  it('reads the join-file capability from the entry or its cloud-status sibling', () => {
    const dir = join(t.root, 'pkg');
    mkdirSync(dir, { recursive: true });
    const entry = join(dir, 'index.js');
    writeFileSync(entry, 'console.log("published")');
    expect(nodeServerHonorsJoinFile(entry)).toBe(false);
    writeFileSync(join(dir, 'cloud-status.js'), 'const name = "SLICC_JOIN_FILE";');
    expect(nodeServerHonorsJoinFile(entry)).toBe(true);
    writeFileSync(entry, 'const name = "SLICC_JOIN_FILE";');
    expect(nodeServerHonorsJoinFile(join(t.root, 'missing.js'))).toBe(false);
  });

  it('masks the join url by default', async () => {
    t.inputs({ 'node-server': FAKE_NODE_SERVER, duration: '1m', 'boot-timeout': '10s' });
    await main({ pollMs: 50 });
    expect(console.log).toHaveBeenCalledWith('::add-mask::https://www.sliccy.ai/join/fake.tray');
  });

  it('fails fast when node-server exits before the join file, and removes credentials', async () => {
    process.env.FAKE_NODE_SERVER = 'exit';
    t.inputs({
      'node-server': FAKE_NODE_SERVER,
      duration: '1m',
      'boot-timeout': '10s',
      model: 'm',
      'secrets-env': 'A=1\nA_DOMAINS=x',
    });
    await expect(main({ pollMs: 50 })).rejects.toThrow(/exited before minting a join URL/);
    expect(existsSync(t.coneConfig)).toBe(false);
    expect(existsSync(join(t.home, 'secrets.env'))).toBe(false);
    expect(readState(t.home)).toBeNull();
  });

  it('times out when the join file never appears and kills the child', async () => {
    process.env.FAKE_NODE_SERVER = 'never';
    t.inputs({ 'node-server': FAKE_NODE_SERVER, duration: '1m', 'boot-timeout': '600ms' });
    await expect(main({ pollMs: 50 })).rejects.toThrow(/did not report a join URL within 1s/);
  });

  it('ignores a stale join file from an earlier leader', async () => {
    process.env.FAKE_NODE_SERVER = 'stale';
    t.inputs({ 'node-server': FAKE_NODE_SERVER, duration: '1m', 'boot-timeout': '600ms' });
    await expect(main({ pollMs: 50 })).rejects.toThrow(/did not report a join URL/);
  });

  it('rejects a missing node-server entry and bad inputs before spawning', async () => {
    t.inputs({ 'node-server': join(t.root, 'nope.js'), duration: '1m' });
    await expect(main()).rejects.toThrow(/node-server entry not found/);
    t.inputs({ 'node-server': FAKE_NODE_SERVER, duration: '9h' });
    await expect(main()).rejects.toThrow(/ceiling/);
    t.inputs({ duration: '1m', mounts: 'bogus' });
    expect(() => readBootInputs()).toThrow(/mounts line 1/);
  });

  function installFakePackage(port) {
    const entryDir = join(t.root, 'pkg', 'dist', 'node-server');
    const uiDir = join(t.root, 'pkg', 'dist', 'ui');
    mkdirSync(entryDir, { recursive: true });
    mkdirSync(uiDir, { recursive: true });
    copyFileSync(FAKE_NODE_SERVER, join(entryDir, 'index.js'));
    writeFileSync(join(uiDir, 'index.html'), '<!doctype html><title>pinned</title>');
    writeFileSync(join(uiDir, 'app.js'), 'console.log(1)');
    t.inputs({
      'node-server': join(entryDir, 'index.js'),
      'pin-webapp': 'true',
      port: String(port),
      duration: '1m',
      'boot-timeout': '10s',
      'mask-join-url': 'false',
    });
    return { uiDir, uiPort: port + 1000 };
  }

  it('serves the package webapp and points the leader at it', async () => {
    const { uiPort } = installFakePackage(24110);
    const result = await main({ pollMs: 50 });
    const state = readState(t.home);
    expect(state.uiServer).toBeTypeOf('number');
    expect(isAlive(state.uiServer)).toBe(true);
    const page = await fetch(`http://127.0.0.1:${uiPort}/`);
    expect(await page.text()).toContain('pinned');
    expect(page.headers.get('document-isolation-policy')).toBe('isolate-and-credentialless');
    const log = readFileSync(state.logPath, 'utf8');
    expect(log).toContain(`WORKER=http://localhost:${uiPort} `);
    expect(log).toContain('TRAY=https://www.sliccy.ai ');
    expect(log).toContain(`BRIDGE_ORIGINS=http://localhost:${uiPort} `);
    expect(result.pid).toBe(state.leader);
  });

  it('keeps an explicit tray hub when the webapp is pinned', async () => {
    installFakePackage(24120);
    t.inputs({ 'tray-worker-base-url': 'https://staging.example/' });
    await main({ pollMs: 50 });
    const log = readFileSync(readState(t.home).logPath, 'utf8');
    expect(log).toContain('TRAY=https://staging.example ');
  });

  it('refuses to pin when ui-origin is also set', async () => {
    installFakePackage(24130);
    t.inputs({ 'ui-origin': 'https://www.sliccy.ai' });
    await expect(main({ pollMs: 50 })).rejects.toThrow(/do not also set ui-origin/);
  });

  it('stops the pinned webapp when the leader never mints a tray', async () => {
    process.env.FAKE_NODE_SERVER = 'exit';
    const { uiDir, uiPort } = installFakePackage(24140);
    await expect(main({ pollMs: 50 })).rejects.toThrow(/exited before minting a join URL/);
    const { listenWebapp } = await import('./serve-webapp.mjs');
    const again = await listenWebapp(uiDir, uiPort);
    await again.close();
  });

  it('does not treat an orphaned listener as the webapp it just started', async () => {
    const ui = join(t.root, 'orphan-ui');
    mkdirSync(ui, { recursive: true });
    writeFileSync(join(ui, 'index.html'), '<title>stale</title>');
    const stale = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<title>stale</title>');
    });
    await new Promise((resolve) => stale.listen(0, '127.0.0.1', () => resolve()));
    const port = stale.address().port;
    try {
      await expect(
        launchPinnedWebapp({
          root: ui,
          port,
          logPath: join(t.root, 'orphan.log'),
          spawnImpl: () => spawn(process.execPath, ['-e', 'process.exit(1)']),
        })
      ).rejects.toThrow(/exited before it was ready/);
    } finally {
      await new Promise((resolve) => stale.close(() => resolve()));
    }
  });

  it('reports why the pinned webapp did not come up', async () => {
    const fetchImpl = async () => ({ ok: false, status: 503 });
    await expect(waitForWebapp(9, { timeoutMs: 120, fetchImpl })).rejects.toThrow(/HTTP 503/);
    const throwing = async () => {
      throw new Error('refused');
    };
    await expect(waitForWebapp(9, { timeoutMs: 120, fetchImpl: throwing })).rejects.toThrow(
      /refused/
    );
    await expect(
      waitForWebapp(9, {
        timeoutMs: 200,
        token: 'ours',
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          text: async () => '<title>stale</title>',
        }),
      })
    ).rejects.toThrow(/not the pinned webapp/);
    await expect(
      waitForWebapp(9, {
        timeoutMs: 5_000,
        token: 'ours',
        exited: () => 1,
        fetchImpl: async () => ({ ok: true, text: async () => 'ours' }),
      })
    ).rejects.toThrow(/exited before it was ready \(1\)/);
    const bare = join(t.root, 'no-ui');
    mkdirSync(bare);
    await expect(
      launchPinnedWebapp({ root: bare, port: 9, logPath: join(t.root, 'ui.log') })
    ).rejects.toThrow(/index.html is missing/);
    const ui = join(t.root, 'ui-log');
    mkdirSync(ui);
    writeFileSync(join(ui, 'index.html'), 'ok');
    const logPath = join(t.root, 'ui-server.log');
    writeFileSync(logPath, 'ui failed while binding\n');
    await expect(
      launchPinnedWebapp({
        root: ui,
        port: 9,
        logPath,
        spawnImpl: () => ({ pid: null }),
        waitImpl: async () => {
          throw new Error('down');
        },
      })
    ).rejects.toThrow(/down[\s\S]*ui failed while binding/);
    await expect(
      launchPinnedWebapp({
        root: ui,
        port: 9,
        logPath: join(t.root, 'missing-ui.log'),
        spawnImpl: () => ({ pid: null }),
        waitImpl: async () => {
          throw 'x';
        },
      })
    ).rejects.toThrow(/^x$/);
  });

  it('installs sliccy through npm into a private prefix', () => {
    const exec = vi.fn((cmd, args) => {
      expect(cmd).toBe('npm');
      expect(args).toEqual([
        'install',
        '--prefix',
        join(t.home, 'leader'),
        '--no-audit',
        '--no-fund',
        '--ignore-scripts',
        '--omit=dev',
        'sliccy@6.1.0',
      ]);
      const entry = join(t.home, 'leader', 'node_modules', 'sliccy', 'dist', 'node-server');
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'index.js'), '');
    });
    expect(installNodeServer(t.home, '6.1.0', exec)).toBe(
      join(t.home, 'leader', 'node_modules', 'sliccy', 'dist', 'node-server', 'index.js')
    );
    expect(() => installNodeServer(join(t.root, 'other'), 'latest', vi.fn())).toThrow(/is missing/);
    t.inputs({ 'node-server': '', 'slicc-version': '6.1.0' });
    expect(resolveNodeServer(t.home, exec)).toMatch(/index\.js$/);
  });

  it('defaults slicc-version to the six dist-tag, never latest', () => {
    expect(DEFAULT_SLICC_VERSION).toBe('six');
    const view = vi.fn(() => JSON.stringify({ six: '6.261.0', latest: '7.1.0' }));
    expect(resolveSliccVersion('', view)).toBe('six');
    expect(resolveSliccVersion('six', view)).toBe('six');
    expect(view).toHaveBeenCalledWith(
      'npm',
      ['view', 'sliccy', 'dist-tags', '--json'],
      expect.objectContaining({ encoding: 'utf8' })
    );
  });

  it('resolveSliccVersion passes an explicit version or tag through without asking npm', () => {
    const view = vi.fn();
    expect(resolveSliccVersion('6.1.0', view)).toBe('6.1.0');
    expect(resolveSliccVersion('latest', view)).toBe('latest');
    expect(view).not.toHaveBeenCalled();
  });

  it('resolveSliccVersion uses latest only while the registry has no six tag', () => {
    expect(resolveSliccVersion('', () => JSON.stringify({ latest: '6.260.44' }))).toBe('latest');
    expect(resolveSliccVersion('', () => JSON.stringify({ six: '', latest: '6.260.44' }))).toBe(
      'latest'
    );
    // No answer, or an unusable one: keep six and let the install retries decide.
    const offline = () => {
      throw new Error('npm error code ENOTFOUND');
    };
    expect(resolveSliccVersion('', offline)).toBe('six');
    expect(resolveSliccVersion('', () => 'not json')).toBe('six');
    expect(resolveSliccVersion('', () => JSON.stringify({}))).toBe('six');
  });

  it('resolveNodeServer installs sliccy@six when slicc-version is unset', () => {
    const installs = [];
    const exec = vi.fn((cmd, args) => {
      if (args[0] === 'view') return JSON.stringify({ six: '6.261.0', latest: '7.1.0' });
      installs.push(args.at(-1));
      const entry = join(t.home, 'leader', 'node_modules', 'sliccy', 'dist', 'node-server');
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'index.js'), '');
    });
    t.inputs({ 'node-server': '', 'slicc-version': '' });
    expect(resolveNodeServer(t.home, exec)).toMatch(/index\.js$/);
    expect(installs).toEqual(['sliccy@six']);
  });

  it('keeps the action and reusable workflow defaults on six', () => {
    const action = readFileSync(
      new URL('../actions/start-leader/action.yml', import.meta.url),
      'utf8'
    );
    expect(action).toMatch(/ {2}slicc-version:\n(?: {4}.*\n)*? {4}default: six\n/);
    const workflow = readFileSync(
      new URL('../../../.github/workflows/slicc-leader.yml', import.meta.url),
      'utf8'
    );
    expect(workflow).toContain("slicc-version: ${{ inputs.slicc-version || 'six' }}");
    expect(workflow).not.toMatch(/slicc-version[^\n]*'latest'/);
  });

  it('installNodeServer retries a failed npm install with backoff', () => {
    const entry = join(t.home, 'leader', 'node_modules', 'sliccy', 'dist', 'node-server');
    let calls = 0;
    const exec = vi.fn(() => {
      calls++;
      if (calls < 3) throw new Error('npm error 404 Not Found - sliccy@6.198.1');
      mkdirSync(entry, { recursive: true });
      writeFileSync(join(entry, 'index.js'), '');
    });
    const wait = vi.fn();
    expect(installNodeServer(t.home, '6.198.1', exec, { delaysMs: [10, 20, 40], wait })).toBe(
      join(entry, 'index.js')
    );
    expect(exec).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[10], [20]]);
  });

  it('installNodeServer rethrows once the retries are exhausted', () => {
    const exec = vi.fn(() => {
      throw new Error('npm error 404 Not Found');
    });
    const wait = vi.fn();
    expect(() => installNodeServer(t.home, '6.198.1', exec, { delaysMs: [10, 20], wait })).toThrow(
      /404 Not Found/
    );
    expect(exec).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[10], [20]]);
  });

  it('writeCredentialFiles removes a stale cone-config when nothing is configured', () => {
    mkdirSync(join(t.root, 'slicc'), { recursive: true });
    writeFileSync(t.coneConfig, '{"stale":true}');
    t.inputs({ 'cone-config': '', 'secrets-env': '' });
    const r = writeCredentialFiles(t.home);
    expect(r.coneConfigWritten).toBe(false);
    expect(existsSync(t.coneConfig)).toBe(false);
    expect(readFileSync(r.secretsFile, 'utf8')).toBe('');
    removeCredentialFiles(r.secretsFile);
    expect(existsSync(r.secretsFile)).toBe(false);
  });

  it('explains an unwritable cone-config directory', () => {
    process.env.SLICC_GW_CONE_CONFIG_PATH = join(t.root, 'blocked', 'cone-config.json');
    writeFileSync(join(t.root, 'blocked'), 'a file, not a dir');
    t.inputs({ model: 'm' });
    expect(() => writeCredentialFiles(t.home)).toThrow(/cannot write .*sudo mkdir/);
  });

  it('pollJoinFile resolves once a fresh file appears', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)']);
    const logPath = join(t.root, 'l.log');
    writeFileSync(logPath, '');
    const p = pollJoinFile({
      child,
      logPath,
      startedAt: Date.now() - 1000,
      timeoutMs: 5000,
      pollMs: 20,
    });
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(
      t.joinFile,
      JSON.stringify({ joinUrl: 'https://x/join/a.b', updatedAt: new Date().toISOString() })
    );
    await expect(p).resolves.toMatchObject({ joinUrl: 'https://x/join/a.b' });
    child.kill();
  });

  it('pollJoinFile fails fast with the cause node-server recorded (#4112)', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)']);
    const logPath = join(t.root, 'l.log');
    writeFileSync(logPath, '');
    const startedAt = Date.now() - 1000;
    // A stale failure from an earlier leader on this runner is ignored.
    writeFileSync(
      `${t.joinFile}.error.json`,
      JSON.stringify({ error: 'old', updatedAt: new Date(startedAt - 60_000).toISOString() })
    );
    const p = pollJoinFile({ child, logPath, startedAt, timeoutMs: 5000, pollMs: 20 });
    await new Promise((r) => setTimeout(r, 60));
    writeFileSync(
      `${t.joinFile}.error.json`,
      JSON.stringify({
        error: 'POST /tray failed after 11 attempts in 86s: HTTP 503',
        updatedAt: new Date().toISOString(),
      })
    );
    await expect(p).rejects.toThrow(
      'leader failed to mint a join URL: POST /tray failed after 11 attempts in 86s: HTTP 503'
    );
    expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
  });

  it('pollJoinFile falls back to the leader log when node-server could not write the file', async () => {
    const child = spawn(process.execPath, ['-e', 'setTimeout(()=>{}, 5000)']);
    const logPath = join(t.root, 'l.log');
    // An earlier boot's failure sits before this boot's offset and is ignored.
    const earlier = '[cloud-status] leader failed to mint a tray: old boot\n';
    writeFileSync(logPath, earlier);
    const p = pollJoinFile({
      child,
      logPath,
      startedAt: Date.now() - 1000,
      timeoutMs: 5000,
      pollMs: 20,
      logOffset: Buffer.byteLength(earlier),
    });
    await new Promise((r) => setTimeout(r, 60));
    appendFileSync(
      logPath,
      '[cloud-status] leader failed to mint a tray: POST /tray failed after 11 attempts in 86s: HTTP 503\n'
    );
    await expect(p).rejects.toThrow(
      'leader failed to mint a join URL: POST /tray failed after 11 attempts in 86s: HTTP 503'
    );
  });

  it('bootLeader can be driven directly', async () => {
    t.inputs({ duration: '1m' });
    const r = await bootLeader({
      home: t.home,
      entry: FAKE_NODE_SERVER,
      ...readBootInputs(),
      pollMs: 50,
    });
    expect(r.trayId).toBe('fake-tray');
  });
});
