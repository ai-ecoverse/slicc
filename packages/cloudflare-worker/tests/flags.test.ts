import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveFlags } from '../src/flags.js';
import { handleWorkerRequest } from '../src/index.js';
import { makeEnv } from './helpers/fake-env.js';

const FEATURE_FLAGS = {
  base: { 'experimental-settings': 'on', theme: 'stable' },
  floats: {
    standalone: {},
    cherry: { 'experimental-settings': 'off' },
  },
};

class FakeCache {
  readonly keys: string[] = [];
  private readonly responses = new Map<string, Response>();

  async match(request: Request): Promise<Response | undefined> {
    this.keys.push(request.url);
    return this.responses.get(request.url)?.clone();
  }

  async put(request: Request, response: Response): Promise<void> {
    this.keys.push(request.url);
    this.responses.set(request.url, response.clone());
  }
}

function request(float?: string, origin?: string): Request {
  const url = new URL('https://www.sliccy.ai/api/flags');
  if (float) url.searchParams.set('float', float);
  return new Request(url, { headers: origin ? { Origin: origin } : undefined });
}

async function flags(float?: string, config: unknown = FEATURE_FLAGS): Promise<Response> {
  return handleWorkerRequest(request(float), makeEnv({ FEATURE_FLAGS: config }));
}

describe('GET /api/flags', () => {
  beforeEach(() => {
    delete (globalThis as Record<string, unknown>).caches;
  });

  afterEach(() => {
    delete (globalThis as Record<string, unknown>).caches;
  });

  it('overlays per-float values on the base string map', async () => {
    const standalone = await flags('standalone');
    await expect(standalone.json()).resolves.toEqual({
      float: 'standalone',
      flags: { 'experimental-settings': 'on', theme: 'stable' },
    });

    const cherry = await flags('cherry');
    await expect(cherry.json()).resolves.toEqual({
      float: 'cherry',
      flags: { 'experimental-settings': 'off', theme: 'stable' },
    });
  });

  it('uses the default profile for missing and unknown floats', async () => {
    await expect((await flags()).json()).resolves.toEqual({
      float: 'default',
      flags: { 'experimental-settings': 'on', theme: 'stable' },
    });
    await expect((await flags('unknown')).json()).resolves.toEqual({
      float: 'default',
      flags: { 'experimental-settings': 'on', theme: 'stable' },
    });
  });

  it('falls back to the valid base map when a float overlay is malformed', async () => {
    const response = await flags('cherry', {
      base: { 'experimental-settings': 'on', cohort: 'base' },
      floats: { cherry: { 'experimental-settings': false } },
    });
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      float: 'default',
      flags: { 'experimental-settings': 'on', cohort: 'base' },
    });
  });

  it('never fails when the entire config is malformed', async () => {
    const response = await flags('cherry', 'not-an-object');
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      float: 'default',
      flags: { 'experimental-settings': 'on' },
    });
  });

  it('mirrors OAuth CORS and caches independently by resolved float', async () => {
    const cache = new FakeCache();
    (globalThis as Record<string, unknown>).caches = { default: cache };
    const env = makeEnv({ FEATURE_FLAGS });

    const standalone = await handleWorkerRequest(
      request('standalone', 'http://localhost:5710'),
      env
    );
    expect(standalone.headers.get('access-control-allow-origin')).toBe('http://localhost:5710');
    expect(standalone.headers.get('vary')).toBe('Origin');
    expect(standalone.headers.get('cache-control')).toBe('public, max-age=300');

    const cached = await handleWorkerRequest(request('standalone', 'http://localhost:5720'), env);
    expect(cached.headers.get('access-control-allow-origin')).toBe('http://localhost:5720');
    const cherry = await handleWorkerRequest(request('cherry'), env);
    expect(cherry.status).toBe(200);

    expect(cache.keys.some((key) => key.endsWith('/api/flags?float=standalone'))).toBe(true);
    expect(cache.keys.some((key) => key.endsWith('/api/flags?float=cherry'))).toBe(true);
  });
});

/**
 * A graduated flag ships from `wrangler.jsonc`, not from the webapp's bundled
 * default: a `base` value OUTRANKS the default, so an entry left at "off"
 * keeps the feature off for every float that reaches the worker however the
 * bundle ships it. This guard couples the two, so a silent revert fails here
 * instead of in production. (It also has to hold in EVERY env — staging runs
 * the e2e, which exercises the shipped default rather than a seeded override.)
 */
describe('graduated flags in wrangler.jsonc', () => {
  // `.href`, not the URL object: this project compiles against
  // @cloudflare/workers-types, whose `URL` is not node's.
  const wrangler = readFileSync(
    fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    'utf-8'
  );
  const values = [...wrangler.matchAll(/"compact-on-idle":\s*"([^"]*)"/g)].map((match) => match[1]);

  it('pins compact-on-idle ON in every env (production + staging)', () => {
    expect(values.length).toBeGreaterThanOrEqual(2);
    for (const value of values) expect(value).toBe('on');
  });
});

/**
 * `seven-default` sends new browsers on www to SLICC 7. It merges dark (SLICC 7
 * upgrade plan rev 5, "Cutover order"): off in production's `base`, on in
 * staging's, until the final six release turns production on. Every merge to
 * main deploys production, so a stray "on" here would go live at once.
 */
describe('seven-default in wrangler.jsonc', () => {
  const wrangler = readFileSync(
    fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    'utf-8'
  );
  const staging = wrangler.indexOf('"staging": {');
  const entries = [...wrangler.matchAll(/"seven-default":\s*"([^"]*)"/g)].map((match) => ({
    env: (match.index ?? 0) < staging ? 'production' : 'staging',
    value: match[1],
  }));

  it('is off in production and on in staging', () => {
    expect(staging).toBeGreaterThan(-1);
    expect(entries).toEqual([
      { env: 'production', value: 'off' },
      { env: 'staging', value: 'on' },
    ]);
  });
});

/**
 * `seven-required` merges DARK (slicc-7-upgrade plan, Cutover order): every
 * merge to main deploys production, so production serves "off" until the final
 * six release flips it, while staging serves "on" for QA. A `base` value
 * outranks the bundled default, so these two entries are what each env runs.
 */
describe('seven-required in wrangler.jsonc', () => {
  // Whole-line comments only (this file has no trailing ones); `//` inside a
  // string such as `chrome-extension://` is never at the start of a line.
  const parsed = JSON.parse(
    readFileSync(fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href), 'utf-8')
      .split('\n')
      .filter((line) => !/^\s*\/\//.test(line))
      .join('\n')
  ) as {
    vars: { FEATURE_FLAGS: unknown };
    env: { staging: { vars: { FEATURE_FLAGS: unknown } } };
  };

  const served = async (config: unknown, float: string): Promise<Record<string, string>> => {
    const response = await handleWorkerRequest(
      new Request(`https://www.sliccy.ai/api/flags?float=${float}`),
      makeEnv({ FEATURE_FLAGS: config })
    );
    return ((await response.json()) as { flags: Record<string, string> }).flags;
  };

  it('serves off in production, for every float', async () => {
    for (const float of ['standalone', 'cherry', 'hosted-leader']) {
      expect((await served(parsed.vars.FEATURE_FLAGS, float))['seven-required']).toBe('off');
    }
  });

  it('serves on in staging', async () => {
    const staging = parsed.env.staging.vars.FEATURE_FLAGS;
    expect((await served(staging, 'standalone'))['seven-required']).toBe('on');
  });
});

/**
 * Sliccstart reads `sliccstart-auto-install-sliccy` straight from `/api/flags`
 * and installs Sliccy when the key is missing, so the key must exist in every
 * env for "off" to be able to pause anything. It merges with the final
 * Sliccstart (12-09), on in production and staging; "off" is the kill switch.
 */
describe('sliccstart-auto-install-sliccy in wrangler.jsonc', () => {
  const wrangler = readFileSync(
    fileURLToPath(new URL('../wrangler.jsonc', import.meta.url).href),
    'utf-8'
  );
  const staging = wrangler.indexOf('"staging": {');
  const entries = [...wrangler.matchAll(/"sliccstart-auto-install-sliccy":\s*"([^"]*)"/g)].map(
    (match) => ({
      env: (match.index ?? 0) < staging ? 'production' : 'staging',
      value: match[1],
    })
  );

  it('is on in production and in staging', () => {
    expect(staging).toBeGreaterThan(-1);
    expect(entries).toEqual([
      { env: 'production', value: 'on' },
      { env: 'staging', value: 'on' },
    ]);
  });

  it('reaches Sliccstart through the base profile it reads, on and off', () => {
    for (const value of ['on', 'off']) {
      const config = {
        base: { 'sliccstart-auto-install-sliccy': value },
        floats: { standalone: {} },
      };
      expect(resolveFlags(config, null).flags['sliccstart-auto-install-sliccy']).toBe(value);
      expect(resolveFlags(config, 'standalone').flags['sliccstart-auto-install-sliccy']).toBe(
        value
      );
    }
  });
});
