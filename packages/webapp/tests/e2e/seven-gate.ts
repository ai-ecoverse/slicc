/**
 * Keep the `seven-required` gate open for the E2E suite.
 *
 * The suite drives SLICC 6 turns (prompts, licks, compaction after a turn),
 * which is exactly what the gate refuses. It runs against `wrangler dev
 * --env staging`, and staging's `FEATURE_FLAGS` turns `seven-required` on for
 * QA; after the final six release the bundle turns it on too. So the harness
 * opens the gate the way an operator would, through the CENTRAL value (a
 * `"seven-required": "off"` kill switch), which outranks the bundled default
 * whether or not the flag is still user-toggleable:
 *
 * - every `/api/flags` answer is rewritten to carry `"seven-required": "off"`,
 *   so the page's boot read and its periodic refresh never close the gate;
 * - before any page script runs, the cached answer each float boots on
 *   (`slicc_feature_flags_remote:<float>`) gets the same value, so neither the
 *   page nor the kernel worker (which adopts that cache at init) starts gated
 *   while the first read is in flight.
 *
 * Every other flag keeps the value the worker served. A spec that tests the
 * gate itself opts out with `test.use({ sevenGateOpen: false })`.
 */
import type { BrowserContext } from '@playwright/test';

/** `FEATURE_FLAGS_REMOTE_STORAGE_KEY` in `core/feature-flags-cache.ts`. */
const REMOTE_CACHE_PREFIX = 'slicc_feature_flags_remote:';

/** Every `FeatureFlagFloat`: the cache is per float. */
const FLOATS = [
  'standalone',
  'extension',
  'electron-overlay',
  'extension-detached',
  'hosted-leader',
  'connect',
  'cherry',
  'follower',
] as const;

export const SEVEN_GATE_OPEN_FLAGS = { 'seven-required': 'off' } as const;

export async function openSevenGate(context: BrowserContext): Promise<void> {
  await context.addInitScript(
    ({ prefix, floats, open }) => {
      try {
        for (const float of floats) {
          const key = `${prefix}${float}`;
          let cached: { [flagId: string]: unknown } = {};
          try {
            const parsed: unknown = JSON.parse(localStorage.getItem(key) ?? '{}');
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              cached = parsed as { [flagId: string]: unknown };
            }
          } catch {
            // A corrupt cache is replaced; the next read rewrites it anyway.
          }
          localStorage.setItem(key, JSON.stringify({ ...cached, ...open }));
        }
      } catch {
        // No storage in this frame (an opaque-origin sprinkle or preview).
      }
    },
    { prefix: REMOTE_CACHE_PREFIX, floats: [...FLOATS], open: SEVEN_GATE_OPEN_FLAGS }
  );
  await context.route(
    (url) => url.pathname === '/api/flags',
    async (route) => {
      const response = await route.fetch();
      const body = await readFlagsBody(response);
      if (!body) {
        // Not the flags JSON (an error page): pass it through untouched.
        await route.fulfill({ response });
        return;
      }
      await route.fulfill({
        response,
        json: { ...body, flags: { ...body.flags, ...SEVEN_GATE_OPEN_FLAGS } },
      });
    }
  );
}

/** The `/api/flags` body (`{ float, flags }`), or null when it is not one. */
async function readFlagsBody(response: {
  json(): Promise<unknown>;
}): Promise<{ float?: unknown; flags: { [flagId: string]: string } } | null> {
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const flags = (parsed as { flags?: unknown }).flags;
  if (typeof flags !== 'object' || flags === null || Array.isArray(flags)) return null;
  return parsed as { float?: unknown; flags: { [flagId: string]: string } };
}
