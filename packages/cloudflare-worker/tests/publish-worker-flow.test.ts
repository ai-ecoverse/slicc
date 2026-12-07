import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const releaseScript = resolve('packages/cloudflare-worker/scripts/publish-worker.sh');

interface ReleaseOptions {
  archiveStatus?: number;
  lifecycleStatus?: number;
  bundleStatus?: number;
  workerDeploy?: string;
}

/** Execute the actual release script, with every network-capable command stubbed. */
function release(
  gate: 'skip' | 'deploy',
  { archiveStatus = 0, lifecycleStatus = 0, bundleStatus = 0, workerDeploy }: ReleaseOptions = {}
) {
  const cwd = mkdtempSync(join(tmpdir(), 'slicc-release-flow-'));
  const bin = join(cwd, 'bin');
  const trace = join(cwd, 'trace');
  const template = join(cwd, 'packages/dev-tools/e2b-template/scripts');
  try {
    mkdirSync(bin);
    mkdirSync(template, { recursive: true });
    writeFileSync(trace, '');
    // The bundle stub checks what the release archive is built from: the
    // --outdir of every deploy (or dry run) and, for deploys, wrangler's output
    // file, all under one --work-dir.
    writeFileSync(
      join(bin, 'node'),
      `#!/bin/sh
case "$1" in
  */release-native.mjs)
    echo gate >> "$TEST_TRACE"
    echo "$TEST_GATE"
    ;;
  */upload-assets-to-r2.mjs)
    echo archive >> "$TEST_TRACE"
    exit "$TEST_ARCHIVE_STATUS"
    ;;
  */verify-preview-lifecycle.mjs)
    echo lifecycle >> "$TEST_TRACE"
    exit "$TEST_LIFECYCLE_STATUS"
    ;;
  */release-hub-bundle.mjs)
    work="\${2#--work-dir=}"
    for label in hub preview; do
      [ -f "$work/$label/bundle.js" ] || { echo "missing $label bundle" >&2; exit 98; }
      if [ "$3" = "--gate=deploy" ]; then
        grep -q '"type":"deploy"' "$work/$label.wrangler-output.ndjson" || exit 97
      fi
    done
    echo "bundle $3" >> "$TEST_TRACE"
    exit "$TEST_BUNDLE_STATUS"
    ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 }
    );
    writeFileSync(
      join(bin, 'npx'),
      `#!/bin/sh
outdir() {
  while [ $# -gt 0 ]; do
    [ "$1" = "--outdir" ] && { mkdir -p "$2" && echo x > "$2/bundle.js"; return 0; }
    shift
  done
  exit 96
}
label() {
  case "$1" in
    *wrangler-preview.jsonc) echo preview ;;
    *wrangler.jsonc) echo hub ;;
    *) exit 99 ;;
  esac
}
case "$1 $2 $3" in
  "wrangler secret put")
    echo secret >> "$TEST_TRACE"
    cat > /dev/null
    ;;
  "wrangler deploy --config")
    name="$(label "$4")"
    echo "$name" >> "$TEST_TRACE"
    [ -n "$WRANGLER_OUTPUT_FILE_PATH" ] || exit 95
    echo '{"type":"deploy","worker_name":"x","version_id":"v"}' >> "$WRANGLER_OUTPUT_FILE_PATH"
    outdir "$@"
    ;;
  "wrangler deploy --dry-run")
    echo "dry-$(label "$5")" >> "$TEST_TRACE"
    outdir "$@"
    ;;
  "vitest run --project") echo smoke >> "$TEST_TRACE" ;;
  *) exit 99 ;;
esac
`,
      { mode: 0o755 }
    );
    writeFileSync(
      join(template, 'build-template.sh'),
      '#!/bin/sh\necho template >> "$TEST_TRACE"\n'
    );
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: `${bin}${delimiter}${process.env.PATH ?? ''}`,
      RUNNER_TEMP: cwd,
      TEST_TRACE: trace,
      TEST_GATE: gate,
      TEST_ARCHIVE_STATUS: String(archiveStatus),
      TEST_LIFECYCLE_STATUS: String(lifecycleStatus),
      TEST_BUNDLE_STATUS: String(bundleStatus),
      CLOUDFLARE_TURN_API_TOKEN: 'test-only',
      GITHUB_CLIENT_SECRET: 'test-only',
      E2B_API_KEY: 'test-only',
      APNS_PRIVATE_KEY: '',
    };
    delete env.SLICC_WORKER_DEPLOY;
    if (workerDeploy !== undefined) env.SLICC_WORKER_DEPLOY = workerDeploy;
    const result = spawnSync('bash', [releaseScript], {
      cwd,
      encoding: 'utf8',
      timeout: 10_000,
      env,
    });
    if (result.error) throw result.error;
    const leftovers = spawnSync('sh', ['-c', 'ls -d slicc-hub-bundle.* 2>/dev/null'], {
      cwd,
      encoding: 'utf8',
    }).stdout.trim();
    return {
      status: result.status,
      events: readFileSync(trace, 'utf8').trim().split('\n').filter(Boolean),
      leftovers,
    };
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

describe('production worker release ordering', () => {
  it('archives skipped releases without depending on lifecycle API availability', () => {
    expect(release('skip', { lifecycleStatus: 1 })).toEqual({
      status: 0,
      events: ['gate', 'archive', 'dry-hub', 'dry-preview', 'bundle --gate=skip'],
      leftovers: '',
    });
  });

  it('archives before the lifecycle gate and gates every secret and both deployments', () => {
    expect(release('deploy')).toEqual({
      status: 0,
      events: [
        'gate',
        'template',
        'archive',
        'lifecycle',
        'secret',
        'secret',
        'secret',
        'hub',
        'preview',
        'bundle --gate=deploy',
        'smoke',
      ],
      leftovers: '',
    });
  });

  it('does not mutate secrets or deploy when the lifecycle prerequisite fails', () => {
    expect(release('deploy', { lifecycleStatus: 1 })).toEqual({
      status: 1,
      events: ['gate', 'template', 'archive', 'lifecycle'],
      leftovers: '',
    });
  });

  it.each(['skip', 'deploy'] as const)('preserves archive failure as a hard stop on %s', (gate) => {
    expect(release(gate, { archiveStatus: 1 })).toEqual({
      status: 1,
      events: gate === 'skip' ? ['gate', 'archive'] : ['gate', 'template', 'archive'],
      leftovers: '',
    });
  });
});

describe('hub bundle release asset', () => {
  it('SLICC_WORKER_DEPLOY=off keeps the R2 refresh and the archive but deploys nothing', () => {
    expect(release('deploy', { workerDeploy: 'off', lifecycleStatus: 1 })).toEqual({
      status: 0,
      events: ['archive', 'dry-hub', 'dry-preview', 'bundle --gate=off'],
      leftovers: '',
    });
  });

  it('defaults to deploying when SLICC_WORKER_DEPLOY=on', () => {
    expect(release('deploy', { workerDeploy: 'on' }).events).toContain('bundle --gate=deploy');
  });

  it('rejects an unknown SLICC_WORKER_DEPLOY value before doing anything', () => {
    expect(release('deploy', { workerDeploy: 'yes' })).toEqual({
      status: 1,
      events: [],
      leftovers: '',
    });
  });

  // Since the final SLICC 6 release (12-09) sliccy-ai deploys `slicc-tray-hub`,
  // so the release itself passes SLICC_WORKER_DEPLOY=off: even a release with
  // worker/UI changes (gate "deploy") pushes no template, writes no secret and
  // deploys nothing, but still refreshes R2 and packages the hub archive.
  it('the release config runs publish:worker with SLICC_WORKER_DEPLOY=off', () => {
    const releaserc = JSON.parse(readFileSync(resolve('.releaserc.json'), 'utf8')) as {
      plugins: (string | [string, { publishCmd?: string }])[];
    };
    const exec = releaserc.plugins.find(
      (entry): entry is [string, { publishCmd?: string }] =>
        Array.isArray(entry) && entry[0] === '@semantic-release/exec'
    );
    const step = (exec?.[1].publishCmd ?? '')
      .split('&&')
      .map((part) => part.trim())
      .find((part) => part.endsWith('npm run publish:worker'));
    expect(step).toBeDefined();
    const assignments = Object.fromEntries(
      [...(step ?? '').matchAll(/(?:^|\s)([A-Z_]+)=(\S+)/g)].map((m) => [m[1], m[2]])
    );
    expect(assignments.SLICC_WORKER_DEPLOY).toBe('off');
    expect(release('deploy', { workerDeploy: assignments.SLICC_WORKER_DEPLOY })).toEqual({
      status: 0,
      events: ['archive', 'dry-hub', 'dry-preview', 'bundle --gate=off'],
      leftovers: '',
    });
  });

  it('the manual production deploy (worker.yml) refuses to run', () => {
    const workflow = readFileSync(resolve('.github/workflows/worker.yml'), 'utf8');
    const job = workflow.slice(
      workflow.indexOf('\n  deploy-production:'),
      workflow.indexOf('\n    steps:')
    );
    expect(job).toMatch(/\n {4}if: false\n/);
  });

  it.each(['skip', 'deploy'] as const)(
    'fails the release when the archive cannot be packaged on %s',
    (gate) => {
      const { status, events } = release(gate, { bundleStatus: 1 });
      expect(status).toBe(1);
      expect(events.at(-1)).toBe(`bundle --gate=${gate}`);
      expect(events).not.toContain('smoke');
    }
  );
});
