import { SEVEN_REQUIRED_REJECT_CODE } from '@slicc/shared-ts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FEATURE_FLAG_STORAGE_KEY,
  type FeatureFlagFloat,
  getFeatureFlagFloat,
  initFeatureFlags,
  listFlags,
  setFeatureFlagOverride,
  updateCentralFlagValues,
} from '../../src/core/feature-flags.js';
import {
  isSevenRequired,
  isSevenRequiredExempt,
  SEVEN_REQUIRED_EXEMPT_FLOATS,
  SEVEN_REQUIRED_MESSAGE,
  SevenRequiredError,
  sevenRequiredRefusal,
  TurnRefusedError,
  turnRefusalCodeOf,
} from '../../src/core/seven-required.js';

/** Minimal `localStorage` for the override path (vitest runs in node). */
function installStorage(): Map<string, string> {
  const store = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => void store.set(key, value),
    removeItem: (key: string) => void store.delete(key),
  };
  return store;
}

const GATED: readonly FeatureFlagFloat[] = [
  'standalone',
  'extension',
  'electron-overlay',
  'extension-detached',
  'connect',
  'follower',
];

describe('seven-required', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = installStorage();
  });

  afterEach(() => {
    initFeatureFlags('standalone', {});
    delete (globalThis as { localStorage?: unknown }).localStorage;
  });

  // The one test that pins the dark phase. The final six release flips it:
  // `defaultValue: 'on'`, `userToggleable: false`, and the loop's `false`
  // becomes `!isSevenRequiredExempt(float)`.
  it('ships dark: off in the bundle, user-toggleable for QA', () => {
    const flag = listFlags().find((f) => f.id === 'seven-required');
    expect(flag).toMatchObject({ defaultValue: 'off', userToggleable: true });
    expect(flag).not.toHaveProperty('floatDefaults');
    for (const float of [...GATED, 'hosted-leader', 'cherry'] as const) {
      initFeatureFlags(float, {});
      expect(isSevenRequired(float)).toBe(false);
    }
  });

  it('closes on every leader float once central flags turn it on', () => {
    for (const float of GATED) {
      initFeatureFlags(float, { 'seven-required': 'on' });
      expect(isSevenRequired(float), float).toBe(true);
    }
  });

  it('exempts cloud-core hosted leaders and Cherry embeds (plan decision 4)', () => {
    expect([...SEVEN_REQUIRED_EXEMPT_FLOATS].sort()).toEqual(['cherry', 'hosted-leader']);
    for (const float of ['hosted-leader', 'cherry'] as const) {
      expect(isSevenRequiredExempt(float)).toBe(true);
      initFeatureFlags(float, { 'seven-required': 'on' });
      expect(isSevenRequired(float)).toBe(false);
      expect(sevenRequiredRefusal(float)).toBeNull();
    }
  });

  it('turns on per browser with `flags set seven-required on` exactly while user-toggleable', () => {
    const { userToggleable } = listFlags().find((f) => f.id === 'seven-required')!;
    initFeatureFlags('standalone', { 'seven-required': 'off' });
    setFeatureFlagOverride('seven-required', 'on');
    // Dark: QA turns it on over the central off. After the final release the
    // override is refused and the operator's central value decides.
    expect(JSON.parse(store.get(FEATURE_FLAG_STORAGE_KEY) ?? '{}')).toEqual(
      userToggleable ? { 'seven-required': 'on' } : {}
    );
    expect(isSevenRequired('standalone')).toBe(userToggleable);
    // Still never on an exempt float.
    initFeatureFlags('hosted-leader', { 'seven-required': 'off' });
    expect(isSevenRequired('hosted-leader')).toBe(false);
  });

  it('reads the flag at call time, so a central refresh reaches a running realm', () => {
    initFeatureFlags('standalone', { 'seven-required': 'on' });
    expect(isSevenRequired(getFeatureFlagFloat())).toBe(true);
    updateCentralFlagValues('standalone', { 'seven-required': 'off' });
    expect(isSevenRequired(getFeatureFlagFloat())).toBe(false);
  });

  it('refuses with the typed error a follower can show', () => {
    initFeatureFlags('standalone', { 'seven-required': 'on' });
    expect(sevenRequiredRefusal('standalone')).toEqual({
      error: SEVEN_REQUIRED_MESSAGE,
      code: SEVEN_REQUIRED_REJECT_CODE,
    });
    initFeatureFlags('standalone', { 'seven-required': 'off' });
    expect(sevenRequiredRefusal('standalone')).toBeNull();
  });

  it('carries the code on the error and reads it back only when it is known', () => {
    const err = new SevenRequiredError();
    expect(err).toBeInstanceOf(TurnRefusedError);
    expect(err.message).toBe(SEVEN_REQUIRED_MESSAGE);
    expect(turnRefusalCodeOf(err)).toBe(SEVEN_REQUIRED_REJECT_CODE);
    expect(turnRefusalCodeOf({ code: SEVEN_REQUIRED_REJECT_CODE })).toBe('seven-required');
    expect(turnRefusalCodeOf(new Error('kernel busy'))).toBeUndefined();
    expect(turnRefusalCodeOf({ code: 'ENOENT' })).toBeUndefined();
    expect(turnRefusalCodeOf(null)).toBeUndefined();
    expect(turnRefusalCodeOf('seven-required')).toBeUndefined();
  });
});
