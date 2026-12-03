// packages/webapp/tests/e2e/playwright.config.ts
import { defineConfig } from '@playwright/test';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';
import { MQ_ONLY_SPEC_BASENAMES } from './mq-only-specs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');

/** When CI sets `SLICC_E2E_PR=1`, drop the merge-queue-only long tail so the
 *  PR job fills spare capacity under `webapp` / `node-matrix` without owning
 *  the required `ci` signal. See `mq-only-specs.ts`. */
const prSuite = process.env['SLICC_E2E_PR'] === '1';

function resolvePort(name: string, fallback: number): number {
  const value = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(value) && value > 0 && value <= 65_535 ? value : fallback;
}

/** Fixed port for the fake OpenAI-compatible LLM webServer.
 *  Pinned so `seedLocalLlmProvider` can derive a stable baseUrl
 *  without a global setup step. */
export const FAKE_LLM_PORT = resolvePort('SLICC_E2E_FAKE_LLM_PORT', 5781);

/**
 * Standalone-topology ports. node-server no longer serves the UI (the static
 * UI serving was removed), so the harness mirrors production "Standalone": the
 * webapp is served by `wrangler dev` from `dist/ui` on {@link WRANGLER_PORT}
 * (the leader origin / `baseURL`) and dials back to the node-server thin-bridge
 * on {@link BRIDGE_PORT} for CDP + cross-origin `/api`. The CDP proxy's outbound
 * target stays {@link CDP_PORT}, matching the dedicated Chrome process the
 * harness keeps alive across Playwright worker restarts and CI retries.
 */
export const WRANGLER_PORT = resolvePort('SLICC_E2E_WRANGLER_PORT', 8787);
export const BRIDGE_PORT = resolvePort('SLICC_E2E_BRIDGE_PORT', 5710);
export const CDP_PORT = resolvePort('SLICC_E2E_CDP_PORT', 9222);

/**
 * Control-plane port of the `wrangler dev` supervisor (`wrangler-server.ts`).
 * Defaults to {@link WRANGLER_PORT} + 1 so an isolated `SLICC_E2E_WRANGLER_PORT`
 * moves the supervisor with it. The `leaderAlive` fixture POSTs `/restart` here
 * when the leader origin stops answering mid-suite (#2372).
 */
export const WRANGLER_SUPERVISOR_PORT = resolvePort(
  'SLICC_E2E_WRANGLER_SUPERVISOR_PORT',
  WRANGLER_PORT + 1
);

/** Directory wrangler writes its own `wrangler-<ts>.log` crash logs into, and
 *  where the supervisor appends `crash-report.md`. Repo-local (rather than
 *  wrangler's default global config dir) so CI can upload it as an artifact. */
export const WRANGLER_LOG_DIR = resolve(repoRoot, '.wrangler/e2e-logs');

/**
 * Fixed per-process bridge token shared between node-server (`SLICC_BRIDGE_TOKEN`
 * env) and the webapp boot URL (`?bridgeToken=`, appended by `gotoLeader`). A
 * static value is fine for a loopback-only E2E harness — the token's threat
 * model is "remote allowlisted origin (sliccy.ai) with a hostile script", which
 * does not exist locally. node-server gates the `/cdp` upgrade + cross-origin
 * `/api` on it, and the origin allowlist is widened to the wrangler origin via
 * `BRIDGE_DEV_ALLOWED_ORIGINS`.
 */
export const E2E_BRIDGE_TOKEN = 'e2e-fixed-bridge-token';

/** Leader (UI) origin served by wrangler — the Playwright `baseURL`. */
export const LEADER_ORIGIN = `http://localhost:${WRANGLER_PORT}`;

/** Supervisor control plane — loopback only, no auth: it can restart the local
 *  harness's workerd and nothing else. */
export const WRANGLER_SUPERVISOR_ORIGIN = `http://127.0.0.1:${WRANGLER_SUPERVISOR_PORT}`;

/** Local node-server thin-bridge `/cdp` WebSocket URL the leader dials. */
export const BRIDGE_WS_URL = `ws://localhost:${BRIDGE_PORT}/cdp`;

/** Default fixture the harness loads when nothing else is wired. Points
 *  at the reference scenario consumed by `reference-scenario.test.ts`;
 *  override via `FAKE_LLM_FIXTURE` when a test needs different turns.
 *
 *  Short-name form: `FAKE_LLM_FIXTURE=transcript-export` expands to
 *  `packages/webapp/tests/e2e/fake-llm/fixtures/transcript-export.json`
 *  so callers do not need to type the full path. */
const FIXTURES_DIR = resolve(repoRoot, 'packages/webapp/tests/e2e/fake-llm/fixtures');
const DEFAULT_FAKE_LLM_FIXTURE = resolve(FIXTURES_DIR, 'reference-scenario.json');

/** Resolve FAKE_LLM_FIXTURE to an absolute path.
 *  A bare name (no path separators, no .json) is looked up in FIXTURES_DIR. */
function resolveFixturePath(value: string): string {
  if (value.includes('/') || value.includes('\\') || value.endsWith('.json')) {
    return resolve(repoRoot, value);
  }
  return resolve(FIXTURES_DIR, `${value}.json`);
}

export default defineConfig({
  testDir: '.',
  testIgnore: prSuite ? MQ_ONLY_SPEC_BASENAMES.map((name: string) => `**/${name}`) : [],
  webServer: [
    {
      // Keep the agent-driven CDP target outside Playwright's test-worker
      // browser lifecycle. A failed attempt restarts its worker browser; when
      // that browser also owned port 9222, node-server retained its now-stale
      // /devtools/browser/<id> URL and every retry failed with HTTP 404.
      command: `npx tsx ${resolve(repoRoot, 'packages/webapp/tests/e2e/cdp-browser.ts')}`,
      port: CDP_PORT,
      reuseExistingServer: !process.env['CI'],
      env: {
        SLICC_E2E_CDP_PORT: String(CDP_PORT),
      },
    },
    {
      // wrangler serves `dist/ui` (the leader/UI origin) with SPA fallback,
      // exactly as the production worker does. The webapp must be built
      // (`npm run build -w @slicc/webapp` → `dist/ui/index.html`) first; the
      // CI `e2e` job builds it before the E2E step.
      // Staging has routes: [], so workerd preserves the incoming local Host
      // instead of simulating production routes. --route localhost is NOT
      // equivalent: it rewrites token.localhost previews into the app origin.
      // --local uses real local DO/R2 storage, never the deployed staging hub.
      // Staging and production have the same DO bindings; their OAuth IDs and
      // cloud-dashboard origins are not exercised here. Their feature flags
      // differ while the SLICC 7 cutover is dark (`seven-default`,
      // `seven-required` are on in staging only): `seven-default` acts only on
      // www, and the suite opens the `seven-required` gate itself
      // (`seven-gate.ts`), because it drives SLICC 6 turns the gate refuses.
      //
      // wrangler runs under `wrangler-server.ts`, a supervisor, rather than
      // being spawned directly: Playwright never revives a `webServer`, and
      // workerd dies mid-suite often enough (#2372) that the first crash used
      // to fail every remaining spec with `ERR_CONNECTION_REFUSED`. The
      // supervisor re-spawns workerd and exposes `POST /restart`, which the
      // `leaderAlive` fixture in `fixtures.ts` drives.
      command: `npx tsx ${resolve(repoRoot, 'packages/webapp/tests/e2e/wrangler-server.ts')} -- dev --local --env staging --config ${resolve(repoRoot, 'packages/cloudflare-worker/wrangler.jsonc')} --port ${WRANGLER_PORT} --ip 127.0.0.1`,
      env: {
        // Wrangler 4.118 enables local observability by default. Its extra
        // collector can disconnect Miniflare during this long-running suite.
        X_LOCAL_OBSERVABILITY: 'false',
        SLICC_E2E_WRANGLER_PORT: String(WRANGLER_PORT),
        SLICC_E2E_WRANGLER_SUPERVISOR_PORT: String(WRANGLER_SUPERVISOR_PORT),
        // Repo-local crash logs (CI uploads them when the job fails); wrangler
        // otherwise buries them in its global config dir.
        WRANGLER_LOG_PATH: WRANGLER_LOG_DIR,
      },
      // Gate readiness on a real HTTP 200 from `/status`, NOT a bare TCP probe.
      // workerd's `dev` process binds the listen socket well before the worker
      // module + DO stubs finish loading; a `port:` probe passes during that
      // tail, then the first Playwright navigate hits `ERR_CONNECTION_REFUSED`
      // if any of the tail steps crash or drop the listener. `/status` runs the
      // worker's `fetch` handler, so a 200 proves workerd is fully warm.
      //
      // Two invariants this probe depends on — a future refactor that breaks
      // either will silently regress the gate back to bind-time semantics:
      //   1. `packages/cloudflare-worker/wrangler.jsonc` sets
      //      `assets.run_worker_first: true` so `/status` reaches the worker's
      //      `fetch` handler and is not intercepted by the ASSETS binding or
      //      the SPA fallback.
      //   2. `packages/cloudflare-worker/src/index.ts` `/status` handler
      //      returns `200` with `Cache-Control: no-store`, so Playwright's
      //      `url:` probe never gets a cached response mid-startup.
      url: `${LEADER_ORIGIN}/status`,
      reuseExistingServer: !process.env['CI'],
      // wrangler's first cold start (workerd bring-up) can exceed Playwright's
      // 60s default in CI.
      timeout: 120_000,
      // Playwright otherwise SIGKILLs the web server's process group, which the
      // supervisor cannot handle — and its wrangler chain runs in its own group
      // (so a crashed shim's workerd can still be reaped), so the chain would
      // survive the run and squat the leader port. SIGTERM gives the supervisor
      // the moment it needs to take wrangler down with it.
      gracefulShutdown: { signal: 'SIGTERM', timeout: 5_000 },
    },
    {
      // Thin /cdp bridge + `/api` surface only — no UI. `--cdp-port=9222` pins
      // the proxy's outbound CDP target so the agent's `playwright-cli` and the
      // harness's `readCdpPageState` both speak to the dedicated Chrome above.
      // `SLICC_BRIDGE_TOKEN` arms the `/cdp`
      // upgrade gate + cross-origin `/api` token check; `BRIDGE_DEV_ALLOWED_ORIGINS`
      // allowlists the wrangler leader origin so its cross-origin requests pass.
      command: `node ${resolve(repoRoot, 'dist/node-server/index.js')} --serve-only --computer-demo --cdp-port=${CDP_PORT}`,
      port: BRIDGE_PORT,
      reuseExistingServer: !process.env['CI'],
      env: {
        PORT: String(BRIDGE_PORT),
        SLICC_BRIDGE_TOKEN: E2E_BRIDGE_TOKEN,
        BRIDGE_DEV_ALLOWED_ORIGINS: `http://localhost:${WRANGLER_PORT},http://127.0.0.1:${WRANGLER_PORT}`,
      },
    },
    {
      command: `npx tsx ${resolve(repoRoot, 'packages/webapp/tests/e2e/fake-llm/start.ts')}`,
      port: FAKE_LLM_PORT,
      // Always boot a fresh fake server so the turn cursor + fixture are
      // pristine each run; reusing a previous run's process would leak
      // stale cursor state across scenarios.
      reuseExistingServer: false,
      env: {
        FAKE_LLM_PORT: String(FAKE_LLM_PORT),
        FAKE_LLM_HOST: '127.0.0.1',
        FAKE_LLM_FIXTURE: process.env['FAKE_LLM_FIXTURE']
          ? resolveFixturePath(process.env['FAKE_LLM_FIXTURE'])
          : DEFAULT_FAKE_LLM_FIXTURE,
      },
    },
  ],
  use: {
    baseURL: LEADER_ORIGIN,
    // Record traces on the retried attempt so the CI `Upload Playwright
    // artifacts` step has something to hand a reviewer. `on-first-retry`
    // matches `retries: 2` below: the initial attempt runs bare (no perf
    // cost on a green run) and any retry writes a full trace + screenshots.
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
  },
  // HTML reporter feeds the `playwright-report/` upload path; `list` keeps
  // the CI stdout log readable. Without an HTML reporter the report dir is
  // never written and the CI artifact would be empty.
  reporter: process.env['CI'] ? [['html', { open: 'never' }], ['list']] : [['list']],
  // Keep one worker because fake-LLM fixture state and browser-driven scenarios
  // are process-global. The agent-driven Chrome itself is a dedicated webServer
  // process, so retries can restart Playwright's worker without replacing CDP.
  workers: 1,
  fullyParallel: true,
  timeout: 30_000,
  // Real-browser / CDP / model-staging E2E flows are non-deterministic under
  // load; retry only in CI so local runs still fail fast.
  retries: process.env['CI'] ? 2 : 0,
});
