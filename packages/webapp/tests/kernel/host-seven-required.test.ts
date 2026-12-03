/**
 * Wiring guard for the `seven-required` gate (W1 item 2) in `createKernelHost`.
 *
 * The gate itself is covered in `tests/scoops/orchestrator-seven-required.test.ts`
 * and its float rules in `tests/core/seven-required.test.ts`; what has no
 * other coverage is that the host installs it, flag-backed for this realm's
 * float, before `orchestrator.init()` starts the scheduler and restores units.
 * Source-shape assertions in the style of `host-navigation-watcher-own-tab.test.ts`:
 * reaching this code otherwise takes a booted orchestrator.
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const here = dirname(fileURLToPath(import.meta.url));
const hostSource = readFileSync(join(here, '..', '..', 'src', 'kernel', 'host.ts'), 'utf8');
const workerSource = readFileSync(
  join(here, '..', '..', 'src', 'kernel', 'kernel-worker.ts'),
  'utf8'
);

describe('kernel host seven-required wiring', () => {
  it('installs the gate before init, defaulting to the flag for this realm', () => {
    const install = hostSource.indexOf('orchestrator.setSevenRequiredGate(');
    const init = hostSource.indexOf('await orchestrator.init(');
    expect(install).toBeGreaterThan(-1);
    expect(init).toBeGreaterThan(install);
    expect(hostSource.slice(install, install + 200)).toContain(
      'config.sevenRequiredGate ?? (() => isSevenRequired(getFeatureFlagFloat()))'
    );
  });

  it('catches every orchestrator.handleMessage it fires and forgets', () => {
    // A closed gate rejects every one of them; an uncaught one is an
    // unhandled rejection in the worker's error telemetry for every lick or
    // socket frame.
    const calls = [...hostSource.matchAll(/void orchestrator\.handleMessage\(/g)];
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      const rest = hostSource.slice(call.index, call.index + 80);
      expect(rest).toMatch(/^void orchestrator\.handleMessage\(\w+\)\.catch\(/);
    }
  });

  it('adopts the page float before the host is built, so the gate reads the right one', () => {
    const adopt = workerSource.indexOf('initFeatureFlagsFromRemoteCache(init.flagFloat)');
    const host = workerSource.indexOf('await createKernelHost({');
    expect(adopt).toBeGreaterThan(-1);
    expect(host).toBeGreaterThan(adopt);
  });
});
