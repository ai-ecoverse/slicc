import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  applyHostFlagOverrides,
  canOverrideFlag,
  coerceFeatureFlagValue,
  FEATURE_FLAG_STORAGE_KEY,
  getFeatureValue,
  initFeatureFlags,
  isFeatureEnabled,
  listFlags,
  onCentralFlagValuesUpdated,
  readFeatureFlagOverrides,
  resolveFlags,
  resolveFlagValue,
  setFeatureFlagOverride,
  updateCentralFlagValues,
  writeFeatureFlagOverrides,
} from '../../src/core/feature-flags.js';

function makeMemoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, String(value)),
    removeItem: (key) => void values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  } as Storage;
}

beforeEach(() => {
  vi.stubGlobal('localStorage', makeMemoryStorage());
  initFeatureFlags('standalone');
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('feature flag registry', () => {
  it('lists the registered flags', () => {
    expect(listFlags()).toEqual([
      expect.objectContaining({
        id: 'experimental-settings',
        label: 'Experimental settings',
        defaultValue: 'on',
        userToggleable: false,
      }),
      expect.objectContaining({
        id: 'panel-layouts',
        label: 'Panel layouts',
        defaultValue: 'off',
        userToggleable: true,
      }),
      expect.objectContaining({
        id: 'agentic-memory',
        label: 'Agentic memory',
        description:
          'Curate session memory with a background agent instead of a one-shot extraction call.',
        defaultValue: 'off',
        userToggleable: true,
      }),
      expect.objectContaining({
        id: 'multiple-cones',
        label: 'Multiple cones',
        // Graduated (#2280): on by default, out of Settings → Experimental,
        // and carved out for Cherry.
        defaultValue: 'on',
        floatDefaults: { cherry: 'off' },
        userToggleable: false,
      }),
      expect.objectContaining({
        id: 'compact-on-idle',
        label: 'Compact on idle',
        // Graduated: on by default and out of Settings → Experimental. Uniform
        // across floats (no `floatDefaults`) — a float that cannot compact
        // never arms a round, so there is nothing to carve out.
        defaultValue: 'on',
        userToggleable: false,
      }),
      expect.objectContaining({
        id: 'memory-v2',
        label: 'Memory v2',
        description:
          'Searchable session history, scoop pre-compaction snapshots, and the gelatiere — a resident advisor that reviews your sessions and suggests skills and use cases.',
        defaultValue: 'off',
        userToggleable: true,
      }),
      expect.objectContaining({
        id: 'live-model-catalog',
        label: 'Live model catalogue',
        defaultValue: 'on',
        userToggleable: false,
      }),
      expect.objectContaining({
        id: 'no-default-skills',
        label: 'No default skills',
        defaultValue: 'off',
        userToggleable: true,
      }),
      expect.objectContaining({
        id: 'seven-banner',
        label: 'SLICC 7 banner',
        defaultValue: 'on',
        userToggleable: true,
      }),
      // Dark until the final six release, which sets 'on' and `userToggleable: false`.
      expect.objectContaining({
        id: 'seven-default',
        label: 'SLICC 7 for new browsers',
        defaultValue: 'off',
        userToggleable: true,
      }),
      // Dark until the final six release flips it (default 'on',
      // userToggleable false); toggleable so QA can turn it on per browser.
      expect.objectContaining({
        id: 'seven-required',
        label: 'SLICC 7 required',
        defaultValue: 'off',
        userToggleable: true,
      }),
      expect.objectContaining({
        // Read by Sliccstart, not the webapp; registered for lint:dead-flags.
        id: 'sliccstart-auto-install-sliccy',
        defaultValue: 'on',
        userToggleable: false,
      }),
    ]);
    expect(listFlags()[0]).not.toHaveProperty('overridableFloats');
    expect(listFlags()[2]).not.toHaveProperty('floatDefaults');
  });

  it('records since as an ISO date on every flag', () => {
    for (const flag of listFlags()) {
      expect(flag.since).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('gates panel layouts OFF by default on every float', () => {
    // Uniform across floats — no `floatDefaults` — so there is one answer to
    // "are panels on here", including inside a Cherry embed that pushes a layout.
    for (const float of [
      'standalone',
      'extension',
      'electron-overlay',
      'cherry',
      'follower',
    ] as const) {
      expect(resolveFlagValue('panel-layouts', float)).toBe('off');
    }
  });

  it('lets the USER turn panel layouts on — it is toggleable, unlike the settings gate', () => {
    expect(resolveFlagValue('panel-layouts', 'standalone', { 'panel-layouts': 'on' })).toBe('on');
  });

  it('gates agentic memory off on every float and accepts a local override', () => {
    for (const float of [
      'standalone',
      'extension',
      'electron-overlay',
      'extension-detached',
      'hosted-leader',
      'connect',
      'cherry',
      'follower',
    ] as const) {
      initFeatureFlags(float);
      expect(isFeatureEnabled('agentic-memory')).toBe(false);
    }

    initFeatureFlags('standalone');
    setFeatureFlagOverride('agentic-memory', 'on');
    expect(isFeatureEnabled('agentic-memory')).toBe(true);
  });

  it('gates memory-v2 off by default and accepts a local override', () => {
    initFeatureFlags('standalone');
    expect(isFeatureEnabled('memory-v2')).toBe(false);
    setFeatureFlagOverride('memory-v2', 'on');
    expect(isFeatureEnabled('memory-v2')).toBe(true);
    const def = listFlags().find((f) => f.id === 'memory-v2');
    expect(def).toEqual(
      expect.objectContaining({
        id: 'memory-v2',
        label: 'Memory v2',
        description:
          'Searchable session history, scoop pre-compaction snapshots, and the gelatiere — a resident advisor that reviews your sessions and suggests skills and use cases.',
        defaultValue: 'off',
        userToggleable: true,
      })
    );
  });

  it('turns multiple cones ON everywhere except a Cherry embed (#2280)', () => {
    // Graduated. Cherry is the one carve-out: a garnish in someone else's
    // page stays single-cone, the same shape as `experimental-settings`.
    for (const float of [
      'standalone',
      'extension',
      'electron-overlay',
      'extension-detached',
      'hosted-leader',
      'connect',
      'follower',
    ] as const) {
      initFeatureFlags(float);
      expect(isFeatureEnabled('multiple-cones')).toBe(true);
    }

    initFeatureFlags('cherry');
    expect(isFeatureEnabled('multiple-cones')).toBe(false);
  });

  it('ignores a user override of multiple cones — it left the settings UI (#2280)', () => {
    // `userToggleable: false` is what removes the row from Settings →
    // Experimental, and `canOverride` makes that stick at the resolver: a
    // stale `off` from before the graduation cannot keep a user on one cone,
    // and a Cherry host cannot push `on` into its embed.
    // A stale `off` written before the graduation survives in storage — what
    // changes is that the resolver stops honouring it.
    localStorage.setItem(FEATURE_FLAG_STORAGE_KEY, JSON.stringify({ 'multiple-cones': 'off' }));
    initFeatureFlags('standalone');
    expect(readFeatureFlagOverrides()['multiple-cones']).toBe('off');
    expect(isFeatureEnabled('multiple-cones')).toBe(true);

    // And nothing can write a new one, so the settings row could not come back
    // by the back door.
    localStorage.removeItem(FEATURE_FLAG_STORAGE_KEY);
    setFeatureFlagOverride('multiple-cones', 'off');
    expect(readFeatureFlagOverrides()['multiple-cones']).toBeUndefined();

    initFeatureFlags('cherry');
    expect(applyHostFlagOverrides({ 'multiple-cones': 'on' })).toEqual({});
    expect(isFeatureEnabled('multiple-cones')).toBe(false);
  });

  it('still lets the worker turn multiple cones off centrally (#2280)', () => {
    // The remaining kill switch now that the flag is not user-facing. Central
    // values are checked BEFORE the bundled default, so a `base` entry would
    // also outrank the Cherry carve-out — which is why the definition says a
    // central `base` value needs a matching `floats.cherry` one.
    initFeatureFlags('standalone', { 'multiple-cones': 'off' });
    expect(isFeatureEnabled('multiple-cones')).toBe(false);
  });

  it('uses float-aware bundled defaults', () => {
    expect(resolveFlagValue('experimental-settings', 'standalone')).toBe('on');
    expect(resolveFlagValue('experimental-settings', 'extension')).toBe('on');
    expect(resolveFlagValue('experimental-settings', 'cherry')).toBe('off');
  });

  it('ignores a string override for the central-only flag', () => {
    expect(
      resolveFlagValue('experimental-settings', 'standalone', {
        'experimental-settings': 'variant-a',
      })
    ).toBe('on');
  });

  it('ignores an override on a float where overrides are not permitted', () => {
    expect(
      resolveFlagValue('experimental-settings', 'cherry', {
        'experimental-settings': 'on',
      })
    ).toBe('off');
  });

  it('ignores a stored local override for the central-only flag', () => {
    localStorage.setItem(
      FEATURE_FLAG_STORAGE_KEY,
      JSON.stringify({ 'experimental-settings': 'on' })
    );

    initFeatureFlags('standalone', { 'experimental-settings': 'off' });

    expect(getFeatureValue('experimental-settings')).toBe('off');
  });

  it('resolves central value before the bundled default', () => {
    expect(resolveFlags('standalone', { 'experimental-settings': 'off' })).toEqual({
      'experimental-settings': 'off',
      'panel-layouts': 'off',
      'agentic-memory': 'off',
      'multiple-cones': 'on',
      'compact-on-idle': 'on',
      'memory-v2': 'off',
      'live-model-catalog': 'on',
      'no-default-skills': 'off',
      'seven-banner': 'on',
      'seven-default': 'off',
      'seven-required': 'off',
      'sliccstart-auto-install-sliccy': 'on',
    });
    expect(
      resolveFlags(
        'standalone',
        { 'experimental-settings': 'off' },
        { 'experimental-settings': 'on' }
      )
    ).toEqual({
      'experimental-settings': 'off',
      'panel-layouts': 'off',
      'agentic-memory': 'off',
      'multiple-cones': 'on',
      'compact-on-idle': 'on',
      'memory-v2': 'off',
      'live-model-catalog': 'on',
      'no-default-skills': 'off',
      'seven-banner': 'on',
      'seven-default': 'off',
      'seven-required': 'off',
      'sliccstart-auto-install-sliccy': 'on',
    });
  });

  it('round-trips string overrides through one localStorage key', () => {
    writeFeatureFlagOverrides({ 'experimental-settings': 'variant-b' });
    expect(localStorage.getItem(FEATURE_FLAG_STORAGE_KEY)).toBe(
      JSON.stringify({ 'experimental-settings': 'variant-b' })
    );
    expect(readFeatureFlagOverrides()).toEqual({ 'experimental-settings': 'variant-b' });
  });

  it('refuses to persist an override for the central-only flag', () => {
    setFeatureFlagOverride('experimental-settings', 'off');
    expect(readFeatureFlagOverrides()).toEqual({});
    expect(getFeatureValue('experimental-settings')).toBe('on');
  });

  it('reports which flags a local override can actually reach', () => {
    // The Experimental dialog stages toggles, so it can no longer discover a
    // refusal by writing and re-reading — it asks this instead.
    expect(canOverrideFlag('agentic-memory')).toBe(true);
    expect(canOverrideFlag('memory-v2')).toBe(true);
    // Worker-controlled: the dialog it gates must never offer a switch.
    expect(canOverrideFlag('experimental-settings')).toBe(false);
    // Graduated out of Settings, so no longer user-toggleable.
    expect(canOverrideFlag('multiple-cones')).toBe(false);
    expect(canOverrideFlag('not-a-flag' as never)).toBe(false);
  });

  it('agrees with setFeatureFlagOverride about what is refused', () => {
    for (const flag of listFlags()) {
      const before = readFeatureFlagOverrides();
      setFeatureFlagOverride(flag.id, 'on');
      const wrote = readFeatureFlagOverrides()[flag.id] !== before[flag.id];
      expect(wrote).toBe(canOverrideFlag(flag.id));
    }
  });

  it('does not persist an override for cherry', () => {
    initFeatureFlags('cherry');
    setFeatureFlagOverride('experimental-settings', 'on');
    expect(readFeatureFlagOverrides()).toEqual({});
    expect(getFeatureValue('experimental-settings')).toBe('off');
  });

  it('falls back to defaults for corrupt or malformed storage', () => {
    localStorage.setItem(FEATURE_FLAG_STORAGE_KEY, '{not-json');
    expect(getFeatureValue('experimental-settings')).toBe('on');
    localStorage.setItem(
      FEATURE_FLAG_STORAGE_KEY,
      JSON.stringify({
        'experimental-settings': false,
        unknown: 'on',
      })
    );
    expect(readFeatureFlagOverrides()).toEqual({});
  });

  it('does not throw when localStorage is unavailable', () => {
    vi.stubGlobal('localStorage', undefined);
    expect(() => writeFeatureFlagOverrides({ 'experimental-settings': 'off' })).not.toThrow();
    expect(readFeatureFlagOverrides()).toEqual({});
    expect(getFeatureValue('experimental-settings')).toBe('on');
  });

  it('uses the documented boolean coercion', () => {
    for (const value of ['on', 'ON', ' true ', '1']) {
      expect(coerceFeatureFlagValue(value)).toBe(true);
    }
    for (const value of ['off', 'false', '0', 'variant-a', '', undefined]) {
      expect(coerceFeatureFlagValue(value)).toBe(false);
    }
    initFeatureFlags('standalone', { 'experimental-settings': 'true' });
    expect(isFeatureEnabled('experimental-settings')).toBe(true);
  });

  it('degrades an unknown runtime id without throwing', () => {
    const unknownId = 'not-registered' as 'experimental-settings';
    expect(resolveFlagValue(unknownId, 'standalone')).toBeUndefined();
    expect(isFeatureEnabled(unknownId)).toBe(false);
  });
});

describe('applyHostFlagOverrides (Cherry-pushed session flags)', () => {
  it('applies a userToggleable flag for the active float', () => {
    initFeatureFlags('cherry');
    expect(applyHostFlagOverrides({ 'panel-layouts': 'on' })).toEqual({ 'panel-layouts': 'on' });
    expect(getFeatureValue('panel-layouts')).toBe('on');
  });

  it('drops a flag that is not userToggleable, even though the worker trusts centralValues for it', () => {
    initFeatureFlags('cherry');
    expect(applyHostFlagOverrides({ 'experimental-settings': 'on' })).toEqual({});
    expect(getFeatureValue('experimental-settings')).toBe('off');
  });

  it('drops an unrecognized id and a non-string value without throwing', () => {
    initFeatureFlags('cherry');
    expect(
      applyHostFlagOverrides({
        'not-a-real-flag': 'on',
        'panel-layouts': true as unknown as string,
      })
    ).toEqual({});
  });

  it('never persists to localStorage — session-only, like a pushed theme/layout', () => {
    initFeatureFlags('cherry');
    applyHostFlagOverrides({ 'panel-layouts': 'on' });
    expect(readFeatureFlagOverrides()).toEqual({});
  });

  it('is reset on the next initFeatureFlags call (next boot)', () => {
    initFeatureFlags('cherry');
    applyHostFlagOverrides({ 'panel-layouts': 'on' });
    expect(getFeatureValue('panel-layouts')).toBe('on');

    initFeatureFlags('cherry');
    expect(getFeatureValue('panel-layouts')).toBe('off');
  });

  it('a local user override still wins over a host-pushed value', () => {
    initFeatureFlags('cherry');
    applyHostFlagOverrides({ 'panel-layouts': 'on' });
    expect(resolveFlags('cherry', {}, { 'panel-layouts': 'off' })).toEqual(
      expect.objectContaining({ 'panel-layouts': 'off' })
    );
  });
});

describe('onCentralFlagValuesUpdated', () => {
  it('runs after each central refresh, sees the new values, and stops on unsubscribe', () => {
    const seen: boolean[] = [];
    const stop = onCentralFlagValuesUpdated(() => seen.push(isFeatureEnabled('seven-banner')));
    updateCentralFlagValues('standalone', { 'seven-banner': 'off' });
    updateCentralFlagValues('standalone', {});
    stop();
    updateCentralFlagValues('standalone', { 'seven-banner': 'off' });
    expect(seen).toEqual([false, true]);
  });

  it('keeps refreshing and notifying when one listener throws', () => {
    const after = vi.fn();
    const stopBroken = onCentralFlagValuesUpdated(() => {
      throw new Error('broken');
    });
    const stopAfter = onCentralFlagValuesUpdated(after);
    expect(() => updateCentralFlagValues('standalone', { 'seven-banner': 'off' })).not.toThrow();
    expect(after).toHaveBeenCalledOnce();
    expect(isFeatureEnabled('seven-banner')).toBe(false);
    stopBroken();
    stopAfter();
  });
});
