#!/usr/bin/env node
/**
 * Package the tray-hub Worker as a release asset:
 * `artifacts/release/slicc-tray-hub-<version>.tgz`.
 *
 * sliccy-ai vendors six's `slicc-tray-hub` Worker from this archive and deploys
 * it under the same script name (upgrade plan W2), so the archive holds the
 * bytes this release actually deployed. `packages/cloudflare-worker/scripts/
 * publish-worker.sh` runs every `wrangler deploy` with `--outdir` and
 * `WRANGLER_OUTPUT_FILE_PATH` into one work directory, then calls this script:
 *
 *   <work-dir>/hub/                          --outdir of the hub deploy
 *   <work-dir>/preview/                      --outdir of the preview deploy
 *   <work-dir>/hub.wrangler-output.ndjson    WRANGLER_OUTPUT_FILE_PATH (deploys only)
 *   <work-dir>/preview.wrangler-output.ndjson
 *
 * A release that deploys nothing (`--gate=skip`: no worker/UI changes, or
 * `--gate=off`: SLICC_WORKER_DEPLOY=off) fills hub/ and preview/ with fresh
 * `wrangler deploy --dry-run --outdir` bundles instead. Either way this runs at
 * publish, after `release-native.mjs` stamped `src/known-good-macos.json`
 * (which the hub inlines), so the root build's `packages/cloudflare-worker/
 * dist/` (built before that stamp) is never used.
 *
 * Archive layout (paths relative to the archive root, no top-level folder):
 *
 *   manifest.json           tag, commit, wrangler, deployed, Worker version ids
 *   wrangler.jsonc          packages/cloudflare-worker/wrangler.jsonc, byte for byte
 *   wrangler-preview.jsonc  packages/cloudflare-worker/wrangler-preview.jsonc, byte for byte
 *   hub/index.js            slicc-tray-hub entry (one ES module), + .map and wrangler's README.md
 *   preview/preview-worker.js  slicc-preview entry, + .map and README.md
 *   ui/...                  dist/ui as uploaded: wrangler's ignore rules and .assetsignore applied
 *   SHA256SUMS              `sha256sum -c` lines over every other file
 *
 * The archive is written by a small ustar writer (below) instead of the system
 * `tar`: the release runs on macOS, whose bsdtar adds AppleDouble `._*`
 * members and xattr headers that SHA256SUMS would not list, and GNU and BSD
 * tar disagree on the flags that turn that off.
 *
 * Also adds `hubBundle: { fileName, sha256 }` to release-artifacts.json
 * (written by `npm run package:release` in prepare). Both files must exist
 * before @semantic-release/github uploads `artifacts/release/*`; exec's
 * publishCmd runs first.
 *
 * Usage:
 *   node packages/dev-tools/tools/release-hub-bundle.mjs --work-dir=<dir> --gate=deploy|skip|off
 */

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  createReadStream,
  createWriteStream,
  existsSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { basename, join, relative, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { createGzip } from 'node:zlib';
import ignore from 'ignore';
import { isMainModule } from './is-main-module.mjs';

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const HUB_CONFIG = 'packages/cloudflare-worker/wrangler.jsonc';
export const PREVIEW_CONFIG = 'packages/cloudflare-worker/wrangler-preview.jsonc';
export const UI_DIST = 'dist/ui';
export const RELEASE_MANIFEST = 'release-artifacts.json';
export const SUMS_FILE = 'SHA256SUMS';
export const MANIFEST_FILE = 'manifest.json';
export const MANIFEST_SCHEMA = 1;

/**
 * What publish-worker.sh did with the Workers this release: `deploy` (both
 * deployed), `skip` (no worker/UI-relevant changes, production keeps an
 * earlier deploy) or `off` (SLICC_WORKER_DEPLOY=off, nothing deployed).
 */
export const GATES = ['deploy', 'skip', 'off'];

/** The two Workers, keyed by their `name` in the configs. */
export const WORKERS = {
  'slicc-tray-hub': { label: 'hub', config: HUB_CONFIG, archiveConfig: 'wrangler.jsonc' },
  'slicc-preview': {
    label: 'preview',
    config: PREVIEW_CONFIG,
    archiveConfig: 'wrangler-preview.jsonc',
  },
};

// Never uploaded as assets (wrangler's createAssetsIgnoreFunction). `_headers`
// and `_redirects` are applied as routing rules instead, so they still ship.
const WRANGLER_IGNORED = ['/.assetsignore', '/_redirects', '/_headers'];
const ASSET_RULE_FILES = ['_headers', '_redirects'];

/**
 * The file wrangler's `--outdir` writes for a config's `main`: the entry's
 * base name with a `.js` extension (`src/index.ts` → `index.js`).
 *
 * @param {string} configText wrangler.jsonc source
 */
export function bundleEntryName(configText) {
  const main = /"main"\s*:\s*"([^"]+)"/.exec(String(configText))?.[1];
  if (!main) throw new Error('release-hub-bundle: wrangler config has no "main"');
  return `${basename(main).replace(/\.[cm]?[jt]sx?$/, '')}.js`;
}

/** @param {string} version */
export function hubBundleFileName(version) {
  const v = String(version ?? '').trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(v)) {
    throw new Error(`release-hub-bundle: not a release version: ${JSON.stringify(version)}`);
  }
  return `slicc-tray-hub-${v}.tgz`;
}

/**
 * Every file under `dir`, as sorted POSIX paths relative to it, dotfiles
 * included. Symlinks are followed, as wrangler's `stat` does.
 *
 * @param {string} dir
 * @returns {string[]}
 */
export function listFiles(dir) {
  const out = [];
  const walk = (abs) => {
    for (const name of readdirSync(abs)) {
      const child = join(abs, name);
      const stat = statSync(child);
      if (stat.isDirectory()) walk(child);
      else if (stat.isFile()) out.push(relative(dir, child).split(sep).join('/'));
    }
  };
  walk(dir);
  return out.sort(compareBytes);
}

/**
 * The assets tree as wrangler deploys it: every file it uploads (its default
 * ignores plus `.assetsignore`, matched with the same `ignore` library), and
 * the `_headers` / `_redirects` rule files it applies. `.assetsignore` itself
 * is dropped because the tree is already filtered.
 *
 * @param {string} dir
 */
export function listDeployedAssets(dir) {
  const ignoreFile = join(dir, '.assetsignore');
  const patterns = [...WRANGLER_IGNORED];
  if (existsSync(ignoreFile)) patterns.push(...readFileSync(ignoreFile, 'utf8').split('\n'));
  const ignorer = ignore().add(patterns);
  return listFiles(dir).filter(
    (path) => ASSET_RULE_FILES.includes(path) || !ignorer.test(path).ignored
  );
}

/** Byte-order comparison, so the order matches `LC_ALL=C sort`. */
function compareBytes(a, b) {
  return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/**
 * Reject archive paths that `sha256sum -c` or tar extraction would misread.
 *
 * @param {string} path
 */
export function assertArchivePath(path) {
  if (
    !path ||
    path.startsWith('/') ||
    path.endsWith('/') ||
    /[\n\r\\]/.test(path) ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  ) {
    throw new Error(`release-hub-bundle: unsafe archive path ${JSON.stringify(path)}`);
  }
  return path;
}

/**
 * `sha256sum` text-mode lines (`<hex>  <path>`), sorted by path.
 *
 * @param {{ path: string, sha256: string }[]} files
 */
export function formatSha256Sums(files) {
  return [...files]
    .sort((a, b) => compareBytes(a.path, b.path))
    .map(({ path, sha256 }) => `${sha256}  ${assertArchivePath(path)}\n`)
    .join('');
}

/**
 * Parse SHA256SUMS back into `{ path, sha256 }` (the consumer-side check).
 *
 * @param {string} text
 */
export function parseSha256Sums(text) {
  return String(text)
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const match = /^([0-9a-f]{64}) [ *](.+)$/.exec(line);
      if (!match) throw new Error(`release-hub-bundle: bad SHA256SUMS line ${line}`);
      return { sha256: match[1], path: match[2] };
    });
}

/** @param {Buffer | string} data */
export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * The `version_id` of the deploy entry wrangler appended to its output file.
 * null when there is none: a routes-only failure (publish-worker.sh accepts
 * it, the version is live) ends `wrangler deploy` before that entry.
 *
 * @param {string} text ND-JSON from WRANGLER_OUTPUT_FILE_PATH
 * @param {string} workerName
 */
export function deployedVersionId(text, workerName) {
  const deploys = String(text ?? '')
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line))
    .filter((entry) => entry?.type === 'deploy');
  const last = deploys.at(-1);
  if (!last) return null;
  if (last.worker_name !== workerName) {
    throw new Error(
      `release-hub-bundle: wrangler deployed ${JSON.stringify(last.worker_name)}, expected ${workerName}`
    );
  }
  return typeof last.version_id === 'string' && last.version_id ? last.version_id : null;
}

// ---- ustar writer --------------------------------------------------------

const BLOCK = 512;
const RECORD = 20 * BLOCK;

function octal(value, width) {
  return `${value.toString(8).padStart(width - 1, '0')}\0`;
}

/**
 * Split a path into ustar `prefix` + `name`, or null when it needs a pax
 * `path` record (too long, or not plain ASCII).
 *
 * @param {string} path
 * @returns {{ prefix: string, name: string } | null}
 */
export function splitUstarPath(path) {
  if (!/^[\x20-\x7e]*$/.test(path)) return null;
  if (path.length <= 100) return { prefix: '', name: path };
  for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
    const prefix = path.slice(0, i);
    const name = path.slice(i + 1);
    if (prefix.length <= 155 && name.length > 0 && name.length <= 100) return { prefix, name };
  }
  return null;
}

/**
 * One 512-byte ustar header.
 *
 * @param {{ name: string, prefix?: string, size: number, mode: number, mtime: number, type: '0' | '5' | 'x' }} h
 */
export function tarHeader({ name, prefix = '', size, mode, mtime, type }) {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, 'utf8');
  header.write(octal(mode, 8), 100, 'ascii');
  header.write(octal(0, 8), 108, 'ascii');
  header.write(octal(0, 8), 116, 'ascii');
  header.write(octal(size, 12), 124, 'ascii');
  header.write(octal(mtime, 12), 136, 'ascii');
  header.write('        ', 148, 'ascii');
  header.write(type, 156, 'ascii');
  header.write('ustar\0', 257, 'ascii');
  header.write('00', 263, 'ascii');
  header.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return header;
}

/** A pax `path=` record, its length field counting itself. */
export function paxPathRecord(path) {
  const body = ` path=${path}\n`;
  let len = Buffer.byteLength(body);
  while (Buffer.byteLength(`${len}${body}`) !== len) len = Buffer.byteLength(`${len}${body}`);
  return Buffer.from(`${len}${body}`, 'utf8');
}

function padding(size) {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest);
}

function* entryBlocks(path, data, { mode, mtime, type }) {
  const split = splitUstarPath(path);
  if (split) {
    yield tarHeader({ ...split, size: data.length, mode, mtime, type });
  } else {
    const pax = paxPathRecord(path);
    yield tarHeader({ name: 'PaxHeader', size: pax.length, mode: 0o644, mtime, type: 'x' });
    yield pax;
    yield padding(pax.length);
    yield tarHeader({ name: path.slice(-100), size: data.length, mode, mtime, type });
  }
  if (data.length > 0) {
    yield data;
    yield padding(data.length);
  }
}

/**
 * Stream `entries` (sorted by path) as a gzipped ustar archive, each directory
 * before its files, and append SHA256SUMS over the exact bytes written.
 *
 * @param {{ path: string, source: string | Buffer }[]} entries
 * @param {string} outPath
 * @param {{ mtime?: number }} [options] seconds since the epoch
 * @returns {Promise<{ files: { path: string, sha256: string }[] }>}
 */
export async function writeTarGz(entries, outPath, { mtime = Math.floor(Date.now() / 1000) } = {}) {
  const files = [];
  let total = 0;
  const counted = function* (chunks) {
    for (const chunk of chunks) {
      total += chunk.length;
      yield chunk;
    }
  };
  async function* blocks() {
    const dirs = new Set();
    for (const { path, source } of entries) {
      const parts = path.split('/');
      for (let i = 1; i < parts.length; i++) {
        const dir = `${parts.slice(0, i).join('/')}/`;
        if (dirs.has(dir)) continue;
        dirs.add(dir);
        yield* counted(entryBlocks(dir, Buffer.alloc(0), { mode: 0o755, mtime, type: '5' }));
      }
      const data = Buffer.isBuffer(source) ? source : readFileSync(source);
      files.push({ path, sha256: sha256(data) });
      yield* counted(entryBlocks(path, data, { mode: 0o644, mtime, type: '0' }));
    }
    const sums = Buffer.from(formatSha256Sums(files), 'utf8');
    yield* counted(entryBlocks(SUMS_FILE, sums, { mode: 0o644, mtime, type: '0' }));
    yield* counted([Buffer.alloc(2 * BLOCK)]);
    if (total % RECORD !== 0) yield Buffer.alloc(RECORD - (total % RECORD));
  }
  await pipeline(Readable.from(blocks()), createGzip({ level: 9 }), createWriteStream(outPath));
  return { files };
}

/** @param {string} path */
export async function sha256File(path) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  return hash.digest('hex');
}

// ---- release wiring ------------------------------------------------------

/**
 * manifest.json: what this archive is and whether it is live.
 *
 * @param {{ version: string, commit: string | null, wrangler: string | null, gate: string, entries: Record<string, string>, versionIds: Record<string, string | null> }} input
 */
export function buildManifest({ version, commit, wrangler, gate, entries, versionIds }) {
  const workers = {};
  for (const [name, { label, archiveConfig }] of Object.entries(WORKERS)) {
    workers[name] = {
      config: archiveConfig,
      main: `${label}/${entries[name]}`,
      ...(name === 'slicc-tray-hub' && { assets: 'ui' }),
      versionId: versionIds[name] ?? null,
    };
  }
  const doc = {
    schema: MANIFEST_SCHEMA,
    name: 'slicc-tray-hub',
    version,
    tag: `v${version}`,
    commit,
    wrangler,
    deployed: gate === 'deploy',
    gate,
    workers,
  };
  return Buffer.from(`${JSON.stringify(doc, null, 2)}\n`, 'utf8');
}

/**
 * Add `hubBundle` to release-artifacts.json, keeping every other key.
 *
 * @param {string} manifestPath
 * @param {{ fileName: string, sha256: string }} hubBundle
 */
export function updateReleaseManifest(manifestPath, hubBundle) {
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const next = {
    ...manifest,
    hubBundle: { fileName: hubBundle.fileName, sha256: hubBundle.sha256 },
  };
  writeFileSync(manifestPath, `${JSON.stringify(next, null, 2)}\n`);
  return next;
}

function requirePath(path, what) {
  if (!existsSync(path)) {
    throw new Error(`release-hub-bundle: ${what} not found at ${path}`);
  }
}

function gitOutput(root, args) {
  try {
    return (
      execFileSync('git', args, {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim() || null
    );
  } catch {
    return null;
  }
}

/** The wrangler that `npx wrangler` resolves from the worker package. */
function readWranglerVersion(root) {
  try {
    const require = createRequire(join(root, 'packages/cloudflare-worker/package.json'));
    return JSON.parse(readFileSync(require.resolve('wrangler/package.json'), 'utf8')).version;
  } catch {
    return null;
  }
}

/**
 * The archive's entries: `{ path, source }`, `path` relative to the archive
 * root, `source` an absolute file path or a Buffer.
 */
function collectEntries({ root, workDir, manifest }) {
  const tree = (prefix, dir, files) =>
    files.map((rel) => ({ path: `${prefix}/${rel}`, source: join(dir, rel) }));
  const uiDir = resolve(root, UI_DIST);
  const entries = [{ path: MANIFEST_FILE, source: manifest }];
  for (const { label, config, archiveConfig } of Object.values(WORKERS)) {
    entries.push({ path: archiveConfig, source: resolve(root, config) });
    const dir = join(workDir, label);
    entries.push(...tree(label, dir, listFiles(dir)));
  }
  entries.push(...tree('ui', uiDir, listDeployedAssets(uiDir)));
  for (const { path } of entries) assertArchivePath(path);
  return entries.sort((a, b) => compareBytes(a.path, b.path));
}

/**
 * Write the archive from publish-worker.sh's work directory.
 *
 * @param {object} options
 * @param {string} options.workDir
 * @param {string} options.gate one of {@link GATES}
 * @param {string} [options.root]
 * @param {string} [options.releaseDir]
 * @param {string | null} [options.commit]
 * @param {string | null} [options.wrangler]
 * @param {number} [options.mtime]
 * @param {(text: string) => void} [options.log]
 */
export async function packageHubBundle({
  workDir,
  gate,
  root = REPO_ROOT,
  releaseDir = resolve(root, 'artifacts/release'),
  commit = gitOutput(root, ['rev-parse', 'HEAD']),
  wrangler = readWranglerVersion(root),
  mtime = Number(gitOutput(root, ['log', '-1', '--format=%ct'])) || undefined,
  log = (text) => console.log(text),
}) {
  if (!GATES.includes(gate)) {
    throw new Error(`release-hub-bundle: --gate must be one of ${GATES.join('|')}`);
  }
  if (!workDir) throw new Error('release-hub-bundle: --work-dir is required');
  const manifestPath = join(releaseDir, RELEASE_MANIFEST);
  requirePath(manifestPath, `${RELEASE_MANIFEST} (run \`npm run package:release\` first)`);
  requirePath(resolve(root, UI_DIST, 'index.html'), 'the UI build (run `npm run build` first)');
  const { version } = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const fileName = hubBundleFileName(version);

  const entries = {};
  const versionIds = {};
  for (const [name, { label, config }] of Object.entries(WORKERS)) {
    entries[name] = bundleEntryName(readFileSync(resolve(root, config), 'utf8'));
    requirePath(join(workDir, label, entries[name]), `the ${name} bundle`);
    versionIds[name] = null;
    if (gate !== 'deploy') continue;
    const outputFile = join(workDir, `${label}.wrangler-output.ndjson`);
    versionIds[name] = existsSync(outputFile)
      ? deployedVersionId(readFileSync(outputFile, 'utf8'), name)
      : null;
    if (!versionIds[name]) {
      log(`[release-hub-bundle] WARNING: no deploy entry for ${name}; versionId is null.`);
    }
  }

  const manifest = buildManifest({ version, commit, wrangler, gate, entries, versionIds });
  const outPath = join(releaseDir, fileName);
  try {
    const { files } = await writeTarGz(collectEntries({ root, workDir, manifest }), outPath, {
      mtime,
    });
    const digest = await sha256File(outPath);
    updateReleaseManifest(manifestPath, { fileName, sha256: digest });
    log(
      `[release-hub-bundle] Wrote ${relative(root, outPath)} (${files.length + 1} files, gate=${gate}).`
    );
    log(`[release-hub-bundle] sha256 ${digest}`);
    return { fileName, path: outPath, sha256: digest, files };
  } catch (error) {
    rmSync(outPath, { force: true });
    throw error;
  }
}

const HELP = `Usage: node packages/dev-tools/tools/release-hub-bundle.mjs --work-dir=<dir> --gate=deploy|skip|off [--release-dir=<dir>]

Called by packages/cloudflare-worker/scripts/publish-worker.sh. Packages the
hub and preview bundles wrangler wrote to <work-dir>/hub and <work-dir>/preview
(plus their WRANGLER_OUTPUT_FILE_PATH files when --gate=deploy), both wrangler
configs and dist/ui as deployed into <release-dir>/slicc-tray-hub-<version>.tgz
(default release dir: artifacts/release), and records its file name and SHA-256
under "hubBundle" in release-artifacts.json.
Layout: docs/cloudflare-worker-details.md#hub-bundle-asset`;

/** @param {string[]} argv */
export function parseArgs(argv) {
  const value = (flag) => argv.find((a) => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
  return {
    help: argv.includes('--help') || argv.includes('-h'),
    workDir: value('--work-dir'),
    gate: value('--gate'),
    releaseDir: value('--release-dir'),
  };
}

export async function main(argv = process.argv.slice(2), options = {}) {
  const args = parseArgs(argv);
  if (args.help) {
    console.log(HELP);
    return 0;
  }
  const root = options.root ?? REPO_ROOT;
  try {
    await packageHubBundle({
      ...options,
      root,
      workDir: args.workDir && resolve(args.workDir),
      gate: args.gate,
      ...(args.releaseDir && { releaseDir: resolve(root, args.releaseDir) }),
    });
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (isMainModule(import.meta.url)) process.exitCode = await main();
