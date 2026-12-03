import {
  type FeatureFlagFloat,
  type FeatureFlagValues,
  type UntrustedFlagValues,
  updateCentralFlagValues,
} from './feature-flags.js';
import {
  type FeatureFlagsRemoteStorage,
  initFeatureFlagsFromRemoteCache,
  resolveFeatureFlagsRemoteStorage,
  writeFeatureFlagsRemoteCache,
} from './feature-flags-cache.js';

export {
  FEATURE_FLAGS_REMOTE_STORAGE_KEY,
  featureFlagsRemoteCacheKey,
} from './feature-flags-cache.js';

const DEFAULT_FETCH_TIMEOUT_MS = 3_000;

export interface FeatureFlagsRemoteOptions {
  workerBaseUrl: string;
  fetchImpl?: typeof fetch;
  storage?: FeatureFlagsRemoteStorage | null;
  timeoutMs?: number;
}

/**
 * Resolve flags from the last-known-good cache synchronously, then refresh once
 * in the background. The returned promise always fulfills, so boot may safely
 * fire-and-forget it without creating an unhandled rejection.
 */
export function hydrateFeatureFlagsFromRemote(
  float: FeatureFlagFloat,
  options: FeatureFlagsRemoteOptions
): Promise<void> {
  initFeatureFlagsFromRemoteCache(float, options.storage);
  return refreshFeatureFlagsFromRemote(float, options);
}

export async function refreshFeatureFlagsFromRemote(
  float: FeatureFlagFloat,
  options: FeatureFlagsRemoteOptions
): Promise<void> {
  const storage = resolveFeatureFlagsRemoteStorage(options.storage);
  try {
    const url = new URL('/api/flags', `${options.workerBaseUrl.replace(/\/+$/, '')}/`);
    url.searchParams.set('float', float);
    const flags = await fetchCentralFeatureFlags(
      url.toString(),
      options.fetchImpl ?? fetch,
      options.timeoutMs ?? DEFAULT_FETCH_TIMEOUT_MS
    );
    if (!flags) return;
    writeFeatureFlagsRemoteCache(storage, float, flags);
    // The response is an envelope. Its echoed `float` is informational and may
    // be "default"; the page's resolveUiRuntimeMode() result remains authoritative.
    //
    // `updateCentralFlagValues`, not `initFeatureFlags`: this refresh can land
    // after a Cherry host pushed session flags in its handshake (and, on the
    // periodic re-read, long after), and those are session-lived. Re-running
    // boot here would drop them.
    updateCentralFlagValues(float, flags);
  } catch {
    // Remote configuration is best-effort; cached values/defaults stay active.
  }
}

/**
 * One `GET /api/flags` read: the `flags` map, or null when the request fails,
 * answers non-2xx or malformed, or takes longer than `timeoutMs`. Never
 * rejects and never writes the cache; `refreshFeatureFlagsFromRemote` does.
 */
export async function fetchCentralFeatureFlags(
  url: string,
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<FeatureFlagValues | null> {
  const controller = new AbortController();
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  try {
    const timedOut = new Promise<null>((resolve) => {
      timeoutId = setTimeout(() => {
        controller.abort();
        resolve(null);
      }, timeoutMs);
    });
    const request = fetchImpl(url, {
      cache: 'no-store',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
      .then(async (response) => {
        if (!response.ok) return null;
        return readFlagsPayload(await response.json());
      })
      .catch(() => null);
    return await Promise.race([request, timedOut]);
  } catch {
    return null;
  } finally {
    if (timeoutId !== undefined) clearTimeout(timeoutId);
  }
}

function readFlagsPayload(value: unknown): FeatureFlagValues | null {
  if (!isPlainObject(value)) return null;
  const flags = value.flags;
  if (!isPlainObject(flags)) return null;
  if (Object.values(flags).some((flagValue) => typeof flagValue !== 'string')) return null;
  return flags as FeatureFlagValues;
}

function isPlainObject(value: unknown): value is UntrustedFlagValues {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
