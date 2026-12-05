export type FeatureFlagFloat =
  | 'standalone'
  | 'extension'
  | 'electron-overlay'
  | 'extension-detached'
  | 'hosted-leader'
  | 'connect'
  | 'cherry'
  | 'follower';

export type FeatureFlagId =
  | 'experimental-settings'
  | 'panel-layouts'
  | 'agentic-memory'
  | 'multiple-cones'
  | 'compact-on-idle'
  | 'memory-v2'
  | 'live-model-catalog'
  | 'no-default-skills'
  | 'seven-banner'
  | 'seven-default'
  | 'seven-required'
  | 'sliccstart-auto-install-sliccy';
export type FeatureFlagValues = Partial<Record<FeatureFlagId, string>>;

export interface FeatureFlagDefinition {
  readonly id: FeatureFlagId;
  readonly label: string;
  readonly description: string;
  readonly defaultValue: string;
  readonly floatDefaults?: Readonly<Partial<Record<FeatureFlagFloat, string>>>;
  readonly userToggleable: boolean;
  readonly overridableFloats?: readonly FeatureFlagFloat[];
  /**
   * ISO date (`YYYY-MM-DD`) the current bundled default became constant
   * across floats — introduction, or the graduation date if the default
   * later flipped. Reset this when graduating. `lint:dead-flags` warns after
   * 90 days at a constant default; see `docs/feature-flags.md`.
   */
  readonly since: string;
}

export const FEATURE_FLAG_STORAGE_KEY = 'slicc_feature_flags';

const FEATURE_FLAGS: readonly FeatureFlagDefinition[] = Object.freeze([
  Object.freeze({
    id: 'experimental-settings',
    label: 'Experimental settings',
    description: 'Show controls for experimental features.',
    defaultValue: 'on',
    floatDefaults: Object.freeze({ cherry: 'off' }),
    userToggleable: false,
    since: '2026-07-31',
  }),
  Object.freeze({
    id: 'panel-layouts',
    label: 'Panel layouts',
    description: 'Arrange the UI as movable, resizable panels instead of the fixed workbench.',
    // Off everywhere while the dock-tree is still the shipping layout. No
    // `floatDefaults`: the gate is uniform across floats, including a Cherry embed
    // pushing its own layout, so there is one answer to "are panels on here".
    defaultValue: 'off',
    userToggleable: true,
    since: '2026-08-03',
  }),
  Object.freeze({
    id: 'agentic-memory',
    label: 'Agentic memory',
    description:
      'Curate session memory with a background agent instead of a one-shot extraction call.',
    defaultValue: 'off',
    userToggleable: true,
    since: '2026-08-05',
  }),
  Object.freeze({
    id: 'multiple-cones',
    label: 'Multiple cones',
    description:
      'Add, switch between and remove cones from the freezer rail. Extra cones share the workspace.',
    // Graduated (#2280): on for every float that runs the leader shell, and
    // OFF for a Cherry embed — a garnish in someone else's page is a
    // single-cone surface, not a place to spawn work units. Not
    // `userToggleable`: the graduation takes it out of Settings →
    // Experimental, so the only remaining switches are this bundled default
    // and the worker's central `FEATURE_FLAGS` (which, being central, also
    // outranks the Cherry default — a central `base` value for this flag must
    // carry a matching `floats.cherry` entry).
    defaultValue: 'on',
    floatDefaults: Object.freeze({ cherry: 'off' }),
    userToggleable: false,
    since: '2026-08-21',
  }),
  Object.freeze({
    id: 'compact-on-idle',
    label: 'Compact on idle',
    description:
      'When a cone has been idle for a while with a large context, summarize its history in the background. The full transcript is kept in /sessions.',
    // Graduated: the background round ships ON for every float. Not
    // `userToggleable`, so it leaves Settings → Experimental and the only
    // remaining switch is the worker's central `FEATURE_FLAGS` — kept on
    // purpose, because this is the one feature that spends LLM calls with
    // nobody watching and an operator needs an off switch that is not a
    // release. That switch reaches a session already in progress: the page
    // re-reads `/api/flags` every `FEATURE_FLAGS_REFRESH_INTERVAL_MS` and the
    // kernel worker re-adopts the cached payload
    // (`readoptFeatureFlagsFromCache`), so an open tab stops within about one
    // idle window rather than at its next reload. No `floatDefaults`: a float
    // with no agent, model or compaction key never arms a round
    // (`IdleCompaction.gate`), so there is nothing to carve out per float.
    defaultValue: 'on',
    userToggleable: false,
    since: '2026-09-02',
  }),
  Object.freeze({
    id: 'memory-v2',
    label: 'Memory v2',
    description:
      'Searchable session history, scoop pre-compaction snapshots, and the gelatiere — a resident advisor that reviews your sessions and suggests skills and use cases.',
    defaultValue: 'off',
    userToggleable: true,
    since: '2026-09-10',
  }),
  Object.freeze({
    id: 'live-model-catalog',
    label: 'Live model catalogue',
    description:
      "Refresh model lists from pi's hosted catalogue, so newly launched models appear without a release.",
    // On everywhere. Not `userToggleable`: this is an operator kill switch for
    // remotely sourced model data, flipped through the worker's central
    // `FEATURE_FLAGS`. Off means the bundled pi-ai catalogue only — the stored
    // overlay is ignored, not deleted.
    defaultValue: 'on',
    userToggleable: false,
    since: '2026-09-22',
  }),
  Object.freeze({
    id: 'no-default-skills',
    label: 'No default skills',
    description:
      'Do not seed bundled skills into /workspace/skills. Skills already on disk stay, and the cone only sees those. Shared files and /etc still seed.',
    // Off: a normal cone still receives the bundled library. On is the
    // benchmark's `none` condition (and anyone who wants a cone with no
    // shipped skills). Local override, so a shell command can flip it for
    // the next new-session without a worker release.
    defaultValue: 'off',
    userToggleable: true,
    since: '2026-09-27',
  }),
  Object.freeze({
    id: 'seven-banner',
    label: 'SLICC 7 banner',
    description:
      'Show a banner above the chat inviting you to try the upgrade to SLICC 7, with a button to export your profile.',
    // On: SLICC 7 is announced. Settings → Export for SLICC 7 and
    // `export-profile` do not depend on it. Turn it off for everyone with a
    // `"seven-banner": "off"` `base` entry in the worker's `FEATURE_FLAGS`.
    defaultValue: 'on',
    userToggleable: true,
    since: '2026-11-13',
  }),
  Object.freeze({
    id: 'seven-default',
    label: 'SLICC 7 for new browsers',
    description:
      'On the hosted site, send a browser with no SLICC 6 profile to SLICC 7 at /7/. A browser that already has a SLICC 6 profile stays.',
    // Read once, at boot, by `ui/boot/seven-default.ts`, and only for a browser
    // with no six profile. Dark until the final six release (upgrade plan rev 5,
    // "Cutover order"): off in the bundle and in production's `FEATURE_FLAGS`,
    // on in staging's, and user-toggleable so QA can turn it on in a fresh
    // browser on www (a local override outranks the worker). The final release
    // sets `defaultValue: 'on'`, `userToggleable: false`, and production's
    // `FEATURE_FLAGS` to "on"; after that, production's "off" is the kill switch.
    // A new browser whose reading (override, cache, bundle) is off never waits
    // on `/api/flags`, so the worker's "on" alone doesn't send it: flip the bundle.
    defaultValue: 'off',
    userToggleable: true,
    since: '2026-12-03',
  }),
  Object.freeze({
    id: 'seven-required',
    label: 'SLICC 7 required',
    description:
      'Stop taking new prompts until this profile moves to SLICC 7. The composer becomes an Upgrade to SLICC 7 card; chats, files and export stay usable.',
    // DARK until the final six release (slicc-7-upgrade plan, Cutover order).
    // Off in the bundle and in production `FEATURE_FLAGS`, on in staging, and
    // `userToggleable` so QA can turn it on per browser with
    // `flags set seven-required on`. The final release flips it: defaultValue
    // 'on', userToggleable false, production `base` "on". No `floatDefaults`:
    // the Cherry and cloud-core (hosted-leader) exemptions are by float in
    // `core/seven-required.ts`, so a central `base` value cannot reach them.
    defaultValue: 'off',
    userToggleable: true,
    since: '2026-12-03',
  }),
  Object.freeze({
    // unused-flag-ok: read by Sliccstart (swift-launcher RemoteFeatureFlags.swift), not this bundle
    id: 'sliccstart-auto-install-sliccy',
    label: 'Sliccstart installs Sliccy',
    description:
      'Let the final Sliccstart install Sliccy automatically in the background. Off pauses the installation; Sliccstart then offers a manual download.',
    // On: Sliccstart's own bundled default, which it also uses when it cannot
    // read `/api/flags`. Registered here only because every worker
    // `FEATURE_FLAGS` key must name a registry id (`lint:dead-flags`); the
    // webapp never reads it. Not `userToggleable`: a browser-local override
    // cannot reach Sliccstart.
    defaultValue: 'on',
    userToggleable: false,
    since: '2026-12-03',
  }),
]);

const FEATURE_FLAGS_BY_ID = new Map(FEATURE_FLAGS.map((flag) => [flag.id, flag]));
const ENABLED_VALUES = new Set(['1', 'on', 'true']);

let activeFloat: FeatureFlagFloat = 'standalone';
let remoteValues: FeatureFlagValues = {};
/**
 * Session-only overrides pushed by a Cherry host in `handshake.welcome.flags`
 * (or any other embedder-supplied source). Never written to `localStorage` —
 * like a pushed `theme`/`layout`, this must not persist or drift on the
 * shared origin. Reset on every `initFeatureFlags` call (i.e. every boot).
 */
let hostValues: FeatureFlagValues = {};
/** Called after every central refresh; see {@link onCentralFlagValuesUpdated}. */
const centralFlagListeners = new Set<() => void>();

interface FeatureFlagStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function listFlags(): readonly FeatureFlagDefinition[] {
  return FEATURE_FLAGS;
}

export function resolveFlagValue(
  id: FeatureFlagId,
  float: FeatureFlagFloat,
  overrides: Readonly<FeatureFlagValues> = {}
): string | undefined {
  const definition = FEATURE_FLAGS_BY_ID.get(id);
  if (!definition) return undefined;
  const override = overrides[id];
  if (typeof override === 'string' && canOverride(definition, float)) return override;
  const hostValue = hostValues[id];
  if (typeof hostValue === 'string' && canOverride(definition, float)) return hostValue;
  return getBundledDefault(definition, float);
}

/** Resolve every registered flag using local override → host-pushed value → remote value → bundled default. */
export function resolveFlags(
  float: FeatureFlagFloat,
  centralValues: Readonly<FeatureFlagValues> = {},
  overrides: Readonly<FeatureFlagValues> = readFeatureFlagOverrides()
): FeatureFlagValues {
  const resolved: FeatureFlagValues = {};
  for (const definition of FEATURE_FLAGS) {
    const override = overrides[definition.id];
    if (typeof override === 'string' && canOverride(definition, float)) {
      resolved[definition.id] = override;
      continue;
    }
    const hostValue = hostValues[definition.id];
    if (typeof hostValue === 'string' && canOverride(definition, float)) {
      resolved[definition.id] = hostValue;
      continue;
    }
    const centralValue = centralValues[definition.id];
    resolved[definition.id] =
      typeof centralValue === 'string' ? centralValue : getBundledDefault(definition, float);
  }
  return resolved;
}

export function readFeatureFlagOverrides(): FeatureFlagValues {
  try {
    const raw = getStorage()?.getItem(FEATURE_FLAG_STORAGE_KEY);
    if (!raw) return {};
    return sanitizeValues(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function writeFeatureFlagOverrides(overrides: Readonly<FeatureFlagValues>): void {
  try {
    getStorage()?.setItem(FEATURE_FLAG_STORAGE_KEY, JSON.stringify(sanitizeValues(overrides)));
  } catch {
    // Storage is best-effort; bundled and central values remain available without it.
  }
}

/**
 * Whether a local user override for `id` would be honoured on the active
 * float — i.e. whether {@link setFeatureFlagOverride} would do anything.
 *
 * The Experimental dialog stages toggles in memory and only writes them when
 * the user confirms the reload, so it can no longer learn "that was refused"
 * by writing and re-reading. It asks here instead, and a switch it cannot
 * actually apply never pretends otherwise.
 */
export function canOverrideFlag(id: FeatureFlagId): boolean {
  const definition = FEATURE_FLAGS_BY_ID.get(id);
  return definition !== undefined && canOverride(definition, activeFloat);
}

export function setFeatureFlagOverride(id: FeatureFlagId, value: string | undefined): void {
  const definition = FEATURE_FLAGS_BY_ID.get(id);
  if (!definition || !canOverride(definition, activeFloat)) return;
  const overrides = readFeatureFlagOverrides();
  if (typeof value === 'string') overrides[id] = value;
  else delete overrides[id];
  writeFeatureFlagOverrides(overrides);
}

export function initFeatureFlags(
  float: FeatureFlagFloat,
  centralValues: Readonly<FeatureFlagValues> = {}
): void {
  activeFloat = float;
  remoteValues = sanitizeValues(centralValues);
  hostValues = {};
}

/**
 * Replace the central values WITHOUT resetting this session's host-pushed
 * overrides. {@link initFeatureFlags} is boot ("this realm starts here"); this
 * is a later reading of the same boot's central configuration, so an
 * embedder's pushed flags — which live for the session, not for one fetch —
 * have to survive it.
 *
 * This is how an operator's `FEATURE_FLAGS` change reaches a realm that is
 * already running: the page re-reads `/api/flags` periodically, and the kernel
 * worker re-adopts the cached payload when the page's write reaches its
 * storage shim. Without it, every realm ran for its whole lifetime on the
 * values that happened to be cached at boot — which only mattered while no
 * flag gated something unattended, and compact-on-idle does.
 */
export function updateCentralFlagValues(
  float: FeatureFlagFloat,
  centralValues: Readonly<FeatureFlagValues>
): void {
  activeFloat = float;
  remoteValues = sanitizeValues(centralValues);
  for (const listener of centralFlagListeners) {
    try {
      listener();
    } catch {
      // A broken listener must not stop the refresh or the listeners after it.
    }
  }
}

/**
 * Run `listener` after every {@link updateCentralFlagValues}, i.e. whenever a
 * refresh of the central values lands in this realm. For UI that was gated
 * once at boot and has to follow an operator's change in an open tab. Returns
 * the unsubscribe.
 */
export function onCentralFlagValuesUpdated(listener: () => void): () => void {
  centralFlagListeners.add(listener);
  return () => {
    centralFlagListeners.delete(listener);
  };
}

/**
 * Apply session-only flag overrides pushed by an embedder (a Cherry host's
 * `handshake.welcome.flags`). Silently drops any id that isn't a known flag
 * or isn't `userToggleable`-and-allowed for the active float — the same gate
 * a local user override must pass via `canOverride`. This is what keeps a
 * host page from flipping a flag nobody decided was safe for it to touch;
 * unlike the worker's own `centralValues`, an embedder is not a trusted
 * operator of this deployment.
 *
 * Returns the subset that was actually applied, so a caller can warn about
 * anything dropped. Never touches `localStorage` — reset on every
 * `initFeatureFlags` call, exactly like a pushed `theme`/`layout`.
 */
/**
 * Flag values as they arrive from an untrusted source (an embedder's
 * handshake, parsed `localStorage`): keyed by flag id, values unchecked until
 * {@link sanitizeValues} / {@link applyHostFlagOverrides} narrow them.
 */
export interface UntrustedFlagValues {
  readonly [flagId: string]: unknown;
}

export function applyHostFlagOverrides(values: UntrustedFlagValues): FeatureFlagValues {
  const applied: FeatureFlagValues = {};
  for (const [id, value] of Object.entries(values)) {
    const definition = FEATURE_FLAGS_BY_ID.get(id as FeatureFlagId);
    if (!definition || typeof value !== 'string' || !canOverride(definition, activeFloat)) continue;
    applied[definition.id] = value;
  }
  hostValues = { ...hostValues, ...applied };
  return applied;
}

export function getFeatureValue(id: FeatureFlagId): string | undefined {
  return resolveFlags(activeFloat, remoteValues)[id];
}

/** `on`, `true`, and `1` (case-insensitive, surrounding whitespace ignored) are enabled. */
export function coerceFeatureFlagValue(value: string | undefined): boolean {
  return typeof value === 'string' && ENABLED_VALUES.has(value.trim().toLowerCase());
}

export function isFeatureEnabled(id: FeatureFlagId): boolean {
  return coerceFeatureFlagValue(getFeatureValue(id));
}

/**
 * The float this realm resolved its flags for (`initFeatureFlags`); the
 * default `standalone` in a realm that never initialised them.
 */
export function getFeatureFlagFloat(): FeatureFlagFloat {
  return activeFloat;
}

/**
 * Bundled `/workspace/skills` files are not written when this is on.
 * Callers that seed other trees (`/shared`, `/etc`) stay on their own path.
 */
export function noBundledSkillSeed(): boolean {
  return isFeatureEnabled('no-default-skills');
}

function getBundledDefault(definition: FeatureFlagDefinition, float: FeatureFlagFloat): string {
  return definition.floatDefaults?.[float] ?? definition.defaultValue;
}

function canOverride(definition: FeatureFlagDefinition, float: FeatureFlagFloat): boolean {
  return (
    definition.userToggleable &&
    (definition.overridableFloats === undefined || definition.overridableFloats.includes(float))
  );
}

function sanitizeValues(value: unknown): FeatureFlagValues {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return {};
  const candidate = value as UntrustedFlagValues;
  const sanitized: FeatureFlagValues = {};
  for (const definition of FEATURE_FLAGS) {
    const flagValue = candidate[definition.id];
    if (typeof flagValue === 'string') sanitized[definition.id] = flagValue;
  }
  return sanitized;
}

function getStorage(): FeatureFlagStorage | undefined {
  try {
    const storage = (globalThis as { localStorage?: Partial<FeatureFlagStorage> }).localStorage;
    if (typeof storage?.getItem !== 'function' || typeof storage.setItem !== 'function') return;
    return storage as FeatureFlagStorage;
  } catch {
    return undefined;
  }
}
