import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  assertArchivePath,
  bundleEntryName,
  deployedVersionId,
  formatSha256Sums,
  GATES,
  HUB_CONFIG,
  hubBundleFileName,
  listDeployedAssets,
  MANIFEST_FILE,
  main,
  PREVIEW_CONFIG,
  packageHubBundle,
  parseArgs,
  parseSha256Sums,
  paxPathRecord,
  REPO_ROOT,
  SUMS_FILE,
  sha256,
  splitUstarPath,
  tarHeader,
  UI_DIST,
  WORKERS,
} from './release-hub-bundle.mjs';

const read = (path) => readFileSync(join(REPO_ROOT, path), 'utf8');

function write(path, content) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

function filesUnder(dir) {
  const out = [];
  const walk = (abs) => {
    for (const name of readdirSync(abs)) {
      const child = join(abs, name);
      if (statSync(child).isDirectory()) walk(child);
      else out.push(relative(dir, child).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort();
}

function hasCommand(command) {
  try {
    execFileSync('sh', ['-c', `command -v ${command}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const deployLine = (name, versionId) =>
  `${JSON.stringify({ type: 'deploy', version: 1, worker_name: name, version_id: versionId })}\n`;

// A path that needs the ustar prefix split, and one too long for any ustar
// field (pax `path` record).
const SPLIT_PATH = `assets/${'d'.repeat(60)}/${'f'.repeat(60)}.js`;
const PAX_PATH = `assets/${'x'.repeat(170)}/${'y'.repeat(110)}.js`;

// dist/ui as built. `.assetsignore` drops `private/` and `*.secret`; wrangler
// never uploads `.assetsignore` and applies `_headers` as rules.
const UI_BUILT = {
  'index.html': '<!doctype html><title>slicc</title>',
  '.vite/manifest.json': '{"main":"assets/main.js"}',
  '.assetsignore': 'private/\n*.secret\n',
  _headers: '/*\n  X-Test: 1\n',
  'assets/main-abc123.js': 'console.log(1);',
  'assets/key.secret': 'nope',
  'private/notes.txt': 'nope',
  'logos/Sliccy Logo.svg': '<svg/>',
  [SPLIT_PATH]: 'split',
  [PAX_PATH]: 'pax',
};
const UI_DEPLOYED = Object.keys(UI_BUILT)
  .filter((p) => !['.assetsignore', 'assets/key.secret', 'private/notes.txt'].includes(p))
  .sort();

describe('hubBundleFileName', () => {
  it('names the asset after the release version', () => {
    expect(hubBundleFileName('6.260.45')).toBe('slicc-tray-hub-6.260.45.tgz');
  });

  it.each(['', 'v6.1.0', '6.1', 'latest', undefined])('rejects %j', (version) => {
    expect(() => hubBundleFileName(version)).toThrow(/not a release version/);
  });
});

describe('bundleEntryName', () => {
  it('maps the real configs to the files wrangler --outdir writes', () => {
    expect(bundleEntryName(read(HUB_CONFIG))).toBe('index.js');
    expect(bundleEntryName(read(PREVIEW_CONFIG))).toBe('preview-worker.js');
  });

  it('fails without a main entry', () => {
    expect(() => bundleEntryName('{ "name": "x" }')).toThrow(/no "main"/);
  });
});

describe('listDeployedAssets', () => {
  let dir;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'release-hub-assets-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('applies wrangler ignore rules and .assetsignore, keeping rule files', () => {
    for (const [path, content] of Object.entries(UI_BUILT)) write(join(dir, path), content);
    write(join(dir, '_redirects'), '/a /b 301\n');
    expect(listDeployedAssets(dir)).toEqual([...UI_DEPLOYED, '_redirects'].sort());
  });

  it('keeps every file, dotfiles included, without an .assetsignore', () => {
    write(join(dir, '.vite/manifest.json'), '{}');
    write(join(dir, 'index.html'), '');
    expect(listDeployedAssets(dir)).toEqual(['.vite/manifest.json', 'index.html']);
  });
});

describe('deployedVersionId', () => {
  it("reads the last deploy entry's version id", () => {
    const text = `{"type":"wrangler-session","version":1}\n${deployLine('slicc-tray-hub', 'old')}${deployLine('slicc-tray-hub', 'v-123')}`;
    expect(deployedVersionId(text, 'slicc-tray-hub')).toBe('v-123');
  });

  it('is null without a deploy entry (routes-only failure)', () => {
    expect(deployedVersionId('{"type":"wrangler-session"}\n', 'slicc-tray-hub')).toBeNull();
    expect(deployedVersionId('', 'slicc-tray-hub')).toBeNull();
  });

  it('refuses a deploy of another Worker', () => {
    expect(() => deployedVersionId(deployLine('slicc-preview', 'v'), 'slicc-tray-hub')).toThrow(
      /expected slicc-tray-hub/
    );
  });
});

describe('assertArchivePath', () => {
  it('accepts relative POSIX paths, spaces included', () => {
    expect(assertArchivePath('ui/logos/Sliccy Logo.svg')).toBe('ui/logos/Sliccy Logo.svg');
  });

  it.each(['', '/abs', 'dir/', 'a//b', 'a/./b', '../up', 'a\\b', 'line\nbreak'])(
    'rejects %j',
    (path) => {
      expect(() => assertArchivePath(path)).toThrow(/unsafe archive path/);
    }
  );
});

describe('SHA256SUMS', () => {
  it('writes sorted sha256sum text lines and parses them back', () => {
    const files = [
      { path: 'ui/b.js', sha256: 'b'.repeat(64) },
      { path: 'hub/index.js', sha256: 'a'.repeat(64) },
    ];
    const text = formatSha256Sums(files);
    expect(text).toBe(`${'a'.repeat(64)}  hub/index.js\n${'b'.repeat(64)}  ui/b.js\n`);
    expect(parseSha256Sums(text)).toEqual([
      { sha256: 'a'.repeat(64), path: 'hub/index.js' },
      { sha256: 'b'.repeat(64), path: 'ui/b.js' },
    ]);
  });

  it('rejects a malformed line', () => {
    expect(() => parseSha256Sums('nope  x\n')).toThrow(/bad SHA256SUMS line/);
  });
});

describe('ustar helpers', () => {
  it('keeps short paths in the name field', () => {
    expect(splitUstarPath('ui/index.html')).toEqual({ prefix: '', name: 'ui/index.html' });
  });

  it('splits a long path into prefix and name', () => {
    const split = splitUstarPath(`ui/${SPLIT_PATH}`);
    expect(split).not.toBeNull();
    expect(`${split.prefix}/${split.name}`).toBe(`ui/${SPLIT_PATH}`);
    expect(split.name.length).toBeLessThanOrEqual(100);
    expect(split.prefix.length).toBeLessThanOrEqual(155);
  });

  it('falls back to pax for paths ustar cannot hold, or non-ASCII ones', () => {
    expect(splitUstarPath(`ui/${PAX_PATH}`)).toBeNull();
    expect(splitUstarPath('ui/caf\u00e9.txt')).toBeNull();
  });

  it('writes a pax record whose length counts itself', () => {
    for (const path of ['a', 'x'.repeat(95), 'y'.repeat(996)]) {
      const record = paxPathRecord(path).toString('utf8');
      expect(Number(record.split(' ')[0])).toBe(Buffer.byteLength(record));
      expect(record.endsWith(` path=${path}\n`)).toBe(true);
    }
  });

  it('checksums the header the way tar verifies it', () => {
    const header = tarHeader({ name: 'a.txt', size: 3, mode: 0o644, mtime: 1, type: '0' });
    expect(header.length).toBe(512);
    const stored = parseInt(header.subarray(148, 154).toString('ascii'), 8);
    header.write('        ', 148, 'ascii');
    expect(stored).toBe(header.reduce((sum, byte) => sum + byte, 0));
  });
});

describe('packageHubBundle', () => {
  let root;
  let workDir;
  let releaseDir;

  function seedBundles({ outputs = true } = {}) {
    for (const [name, { label, config }] of Object.entries(WORKERS)) {
      const entry = bundleEntryName(read(config));
      write(join(workDir, label, entry), `// ${name}\nexport default {};\n`);
      write(join(workDir, label, `${entry}.map`), '{"version":3}');
      write(join(workDir, label, 'README.md'), `built output for ${name}`);
      if (outputs) {
        write(
          join(workDir, `${label}.wrangler-output.ndjson`),
          deployLine(name, `${label}-version-id`)
        );
      }
    }
  }

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'release-hub-bundle-'));
    workDir = join(root, 'work');
    releaseDir = join(root, 'artifacts/release');
    for (const config of [HUB_CONFIG, PREVIEW_CONFIG]) {
      mkdirSync(dirname(join(root, config)), { recursive: true });
      copyFileSync(join(REPO_ROOT, config), join(root, config));
    }
    for (const [path, content] of Object.entries(UI_BUILT)) {
      write(join(root, UI_DIST, path), content);
    }
    write(
      join(releaseDir, 'release-artifacts.json'),
      `${JSON.stringify({ version: '6.260.45', npmPackageTarball: 'artifacts/release/sliccy-6.260.45.tgz' }, null, 2)}\n`
    );
    seedBundles();
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  const pack = (gate = 'deploy', extra = {}) =>
    packageHubBundle({
      workDir,
      gate,
      root,
      releaseDir,
      commit: 'c0ffee',
      wrangler: '4.168.0',
      mtime: 1_700_000_000,
      log: () => {},
      ...extra,
    });

  function extract(archive) {
    const out = mkdtempSync(join(tmpdir(), 'release-hub-bundle-x-'));
    execFileSync('tar', ['-xzf', archive, '-C', out]);
    return out;
  }

  it('archives both bundles, the configs and dist/ui as deployed, with SHA256SUMS over every file', async () => {
    const result = await pack();
    expect(result.fileName).toBe('slicc-tray-hub-6.260.45.tgz');
    const out = extract(result.path);
    try {
      const extracted = filesUnder(out);
      const sums = parseSha256Sums(readFileSync(join(out, SUMS_FILE), 'utf8'));
      // Every file in the archive is listed, and nothing else is in it
      // (no AppleDouble members, no pax header files).
      expect(sums.map((s) => s.path).sort()).toEqual(extracted.filter((p) => p !== SUMS_FILE));
      for (const { path, sha256: expected } of sums) {
        expect(sha256(readFileSync(join(out, path))), path).toBe(expected);
      }

      expect(readFileSync(join(out, 'wrangler.jsonc'), 'utf8')).toBe(read(HUB_CONFIG));
      expect(readFileSync(join(out, 'wrangler-preview.jsonc'), 'utf8')).toBe(read(PREVIEW_CONFIG));
      expect(filesUnder(join(out, 'hub'))).toEqual(['README.md', 'index.js', 'index.js.map']);
      expect(filesUnder(join(out, 'preview'))).toEqual([
        'README.md',
        'preview-worker.js',
        'preview-worker.js.map',
      ]);
      expect(filesUnder(join(out, 'ui'))).toEqual(UI_DEPLOYED);
      for (const path of UI_DEPLOYED) {
        expect(readFileSync(join(out, 'ui', path), 'utf8')).toBe(UI_BUILT[path]);
      }
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it('writes manifest.json with tag, commit, wrangler, deployed and both version ids', async () => {
    const out = extract((await pack()).path);
    try {
      expect(JSON.parse(readFileSync(join(out, MANIFEST_FILE), 'utf8'))).toEqual({
        schema: 1,
        name: 'slicc-tray-hub',
        version: '6.260.45',
        tag: 'v6.260.45',
        commit: 'c0ffee',
        wrangler: '4.168.0',
        deployed: true,
        gate: 'deploy',
        workers: {
          'slicc-tray-hub': {
            config: 'wrangler.jsonc',
            main: 'hub/index.js',
            assets: 'ui',
            versionId: 'hub-version-id',
          },
          'slicc-preview': {
            config: 'wrangler-preview.jsonc',
            main: 'preview/preview-worker.js',
            versionId: 'preview-version-id',
          },
        },
      });
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it.each(['skip', 'off'])(
    'marks a %s release as not deployed, without version ids',
    async (gate) => {
      rmSync(join(workDir, 'hub.wrangler-output.ndjson'));
      rmSync(join(workDir, 'preview.wrangler-output.ndjson'));
      const out = extract((await pack(gate)).path);
      try {
        const manifest = JSON.parse(readFileSync(join(out, MANIFEST_FILE), 'utf8'));
        expect(manifest).toMatchObject({ deployed: false, gate });
        expect(manifest.workers['slicc-tray-hub'].versionId).toBeNull();
        expect(manifest.workers['slicc-preview'].versionId).toBeNull();
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  );

  it('keeps a deployed release whose version id is unknown (routes-only failure)', async () => {
    writeFileSync(join(workDir, 'hub.wrangler-output.ndjson'), '');
    const log = vi.fn();
    const out = extract((await pack('deploy', { log })).path);
    try {
      const manifest = JSON.parse(readFileSync(join(out, MANIFEST_FILE), 'utf8'));
      expect(manifest.deployed).toBe(true);
      expect(manifest.workers['slicc-tray-hub'].versionId).toBeNull();
      expect(manifest.workers['slicc-preview'].versionId).toBe('preview-version-id');
      expect(log).toHaveBeenCalledWith(
        expect.stringContaining('no deploy entry for slicc-tray-hub')
      );
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  });

  it.runIf(hasCommand('sha256sum') || hasCommand('shasum'))(
    'passes the consumer check `sha256sum -c SHA256SUMS`',
    async () => {
      const out = extract((await pack()).path);
      try {
        const [command, args] = hasCommand('sha256sum')
          ? ['sha256sum', ['-c', SUMS_FILE]]
          : ['shasum', ['-a', '256', '-c', SUMS_FILE]];
        expect(() => execFileSync(command, args, { cwd: out, stdio: 'pipe' })).not.toThrow();
      } finally {
        rmSync(out, { recursive: true, force: true });
      }
    }
  );

  it("records the tgz's file name and SHA-256 in release-artifacts.json", async () => {
    const result = await pack();
    const digest = createHash('sha256').update(readFileSync(result.path)).digest('hex');
    expect(result.sha256).toBe(digest);
    expect(JSON.parse(readFileSync(join(releaseDir, 'release-artifacts.json'), 'utf8'))).toEqual({
      version: '6.260.45',
      npmPackageTarball: 'artifacts/release/sliccy-6.260.45.tgz',
      hubBundle: { fileName: 'slicc-tray-hub-6.260.45.tgz', sha256: digest },
    });
  });

  it('is reproducible for the same inputs and mtime', async () => {
    const first = await pack();
    const second = await pack();
    expect(second.sha256).toBe(first.sha256);
  });

  it('requires package:release to have written release-artifacts.json', async () => {
    rmSync(join(releaseDir, 'release-artifacts.json'));
    await expect(pack()).rejects.toThrow(/npm run package:release/);
  });

  it('requires the UI build', async () => {
    rmSync(join(root, UI_DIST, 'index.html'));
    await expect(pack()).rejects.toThrow(/UI build/);
  });

  it('requires both bundles and writes no archive without them', async () => {
    rmSync(join(workDir, 'preview'), { recursive: true });
    await expect(pack()).rejects.toThrow(/slicc-preview bundle not found/);
    expect(existsSync(join(releaseDir, 'slicc-tray-hub-6.260.45.tgz'))).toBe(false);
  });

  it('rejects an unknown gate and a missing work dir', async () => {
    await expect(pack('maybe')).rejects.toThrow(/--gate must be one of deploy\|skip\|off/);
    await expect(pack('deploy', { workDir: undefined })).rejects.toThrow(/--work-dir/);
  });

  it('leaves no archive behind when packaging fails', async () => {
    const outPath = join(releaseDir, 'slicc-tray-hub-6.260.45.tgz');
    writeFileSync(outPath, 'stale');
    write(join(root, UI_DIST, 'odd\\name.js'), '');
    await expect(pack()).rejects.toThrow(/unsafe archive path/);
    expect(existsSync(outPath)).toBe(false);
  });

  it('refuses a deploy record for another Worker', async () => {
    writeFileSync(join(workDir, 'hub.wrangler-output.ndjson'), deployLine('other', 'v'));
    await expect(pack()).rejects.toThrow(/expected slicc-tray-hub/);
  });
});

describe('main', () => {
  it('parses --work-dir, --gate and --release-dir', () => {
    expect(parseArgs(['--work-dir=/w', '--gate=skip', '--release-dir=out'])).toEqual({
      help: false,
      workDir: '/w',
      gate: 'skip',
      releaseDir: 'out',
    });
    expect(GATES).toEqual(['deploy', 'skip', 'off']);
  });

  it('prints help', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    expect(await main(['--help'])).toBe(0);
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining('slicc-tray-hub-<version>.tgz'));
    logSpy.mockRestore();
  });

  it('returns 1 with the error when packaging fails', async () => {
    const root = mkdtempSync(join(tmpdir(), 'release-hub-bundle-main-'));
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(
        await main(['--work-dir=w', '--gate=skip', '--release-dir=nowhere'], {
          root,
          log: () => {},
        })
      ).toBe(1);
      expect(error).toHaveBeenCalledWith(expect.stringContaining('release-artifacts.json'));
    } finally {
      error.mockRestore();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('release wiring', () => {
  const releaserc = JSON.parse(read('.releaserc.json'));
  const pluginIndex = (name) =>
    releaserc.plugins.findIndex((entry) => (Array.isArray(entry) ? entry[0] : entry) === name);
  const plugin = (name) => releaserc.plugins[pluginIndex(name)]?.[1];
  const publish = read('packages/cloudflare-worker/scripts/publish-worker.sh');

  it('packages in publish-worker.sh (exec publishCmd), before @semantic-release/github uploads', () => {
    // semantic-release runs each step's plugins in array order.
    expect(plugin('@semantic-release/exec').publishCmd).toContain('npm run publish:worker');
    expect(pluginIndex('@semantic-release/exec')).toBeGreaterThan(-1);
    expect(pluginIndex('@semantic-release/exec')).toBeLessThan(
      pluginIndex('@semantic-release/github')
    );
    expect(plugin('@semantic-release/github').assets).toEqual(
      expect.arrayContaining([
        'artifacts/release/*.tgz',
        'artifacts/release/release-artifacts.json',
      ])
    );
    expect(publish).toContain('node packages/dev-tools/tools/release-hub-bundle.mjs');
  });

  it('archives the configs publish-worker.sh deploys and the assets tree they serve', () => {
    expect(publish).toContain(`WRANGLER_CONFIG="${HUB_CONFIG}"`);
    expect(publish).toContain(`PREVIEW_WRANGLER_CONFIG="${PREVIEW_CONFIG}"`);
    expect(read(HUB_CONFIG)).toMatch(/"directory": "\.\.\/\.\.\/dist\/ui\/"/);
    expect(UI_DIST).toBe('dist/ui');
    for (const [name, { config }] of Object.entries(WORKERS)) {
      expect(read(config)).toMatch(new RegExp(`^\\{[\\s\\S]*?"name": "${name}"`));
    }
  });
});
