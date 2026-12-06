# Feature flags

Flags live in three places:

1. The typed registry in `packages/webapp/src/core/feature-flags.ts` (`FeatureFlagId` + `FEATURE_FLAGS`). Unknown ids arriving from the worker or a Cherry host are dropped rather than trusted.
2. The worker's `FEATURE_FLAGS` var in `packages/cloudflare-worker/wrangler.jsonc` (production and staging). Per-float maps overlay `base`. `packages/cloudflare-worker/src/flags.ts` serves `GET /api/flags`.
3. A Cherry host may push `userToggleable` flags at mount (`mountSlicc({ flags })`). That is session-only and cannot flip a flag the registry did not mark safe for the `cherry` float.

Read a flag with `isFeatureEnabled('…')` or `getFeatureValue('…')`. A gate read once at boot does not see the periodic central refresh; UI that must follow it in an open tab subscribes with `onCentralFlagValuesUpdated(listener)`. The Experimental features dialog is generated from `listFlags()`; a new user-toggleable flag needs no extra UI wiring.

`npm run lint:dead-flags` (`packages/dev-tools/tools/check-dead-flags.mjs`) fails when a registry id has no consumer, and when a consumer names an id the registry does not declare. Worker overlay keys and `FALLBACK_BASE_FLAGS` must also name a registered id — that is the string-boundary drift the `FeatureFlagId` union cannot see. A wrangler entry is not a consumer: a flag that exists only in the registry and wrangler, with no `isFeatureEnabled` / `getFeatureValue` / Cherry host read, is dead.

A flag parked on purpose gets `// unused-flag-ok: <reason>` (or `// unused-dep-ok:`) on its registry entry.

## Lifecycle

**Propose.** Add the id to `FeatureFlagId` and `FEATURE_FLAGS`, with `since` set to today (`YYYY-MM-DD`). Default off unless the feature is already the product. Mirror the id in both wrangler `FEATURE_FLAGS` lists only when the worker should override the bundle. Ship a consumer in the same PR.

**Graduate.** When the feature is the product on every float: set `defaultValue` (and wrangler `base`, if present) to the shipping value, set `userToggleable: false` so it leaves Settings → Experimental, and reset `since` to the graduation date. Keep a worker key only if operators still need a kill switch that is not a release — `compact-on-idle` is the example. A `floatDefaults` carve-out (Cherry, usually) means it is not yet 100% and `since` should not be reset for the 90-day clock.

**Retire.** The owner is whoever last set that flag's default — the author of the graduation, or of the original PR if it never graduated. The trigger is either the dead-flag lint, or ninety days at a constant default on every float, which the same gate reports as `stale-flag`. Delete the id, the losing branch, wrangler keys, Cherry examples, and tests that existed only to toggle it. Do not leave an always-true `isFeatureEnabled` call behind.

`experimental-settings` is a control flag for the dialog itself, not a feature in flight; it stays.

## `no-default-skills`

Off by default. While it is on, bundled skills are not written into `/workspace/skills`: not from unit init, not from a filesystem reset, and not from `upgrade apply`. Skills already on disk stay. `/shared`, `/etc`, and `/workspace/scripts` still seed. The cone's skill index is whatever `loadSkills` finds on disk.

A person turns it with the shell, and the next `new-session` is the one that honors it:

```bash
flags set no-default-skills on
flags get no-default-skills
```

The override is stored in the page's localStorage (`slicc_feature_flags`). From the kernel worker, `flags set` writes it through the page and mirrors it back, so the worker that seeds the next cone sees it immediately. The benchmark's `none` condition is this flag. See `packages/bench/CLAUDE.md`.

## `seven-banner`

On by default. While it is on, the leader shell shows the "SLICC 7 is here. **Try the upgrade** · **Export your profile**" banner between the nav and the shell (`packages/webapp/src/ui/wc/wc-seven-banner.ts`). **Try the upgrade** opens `https://www.sliccy.ai/7/`: in the same tab on www, where seven moves the profile in place, and in a new tab anywhere else. A dismissal is remembered per origin (`slicc-seven-upgrade-banner-dismissed`). Settings → **Export for SLICC 7…** and the `export-profile` command work whether the flag is on or off.

Hide it locally with `flags set seven-banner off` and a reload. To hide it for everyone, add `"seven-banner": "off"` to the worker's `FEATURE_FLAGS` `base`. Open tabs follow that change at their next central refresh (`FEATURE_FLAGS_REFRESH_INTERVAL_MS`): the banner appears when the flag turns on and goes away when it turns off, without counting as a dismissal.

## `seven-default`

Sends a new browser on `www.sliccy.ai` to SLICC 7 (SLICC 7 upgrade plan, W1 item 1). `ui/main.ts` runs it right after the step-aside to `/os/` and before anything else six does: a browser with no six profile goes to `/7/` with `location.replace`, keeping the query and the fragment (`ui/boot/seven-default.ts`).

"No six profile" means all three of these are true:

- OPFS has no `/slicc-fs` (the kernel VFS) and no `/slicc-fs-global` (the global VFS).
- IndexedDB has no `slicc-fs` (the VFS before OPFS) and none of the databases six opens (`slicc-groups`, `slicc-work-units`, `agent-sessions`, `browser-coding-agent`, `slicc-mount-table`, `slicc-mount-cache`, `slicc-pending-mount`, `slicc-realm-ca`).
- localStorage has none of the keys six writes (`SIX_LOCAL_STORAGE_KEYS` and `SIX_LOCAL_STORAGE_KEY_PREFIXES`). Seven's keys on the same origin (`slicc-os.*`, `slicc-ui.*`, `slicc-bios.*` and the rest) don't count, and neither do the flag keys (`slicc_feature_flags`, `slicc_feature_flags_remote:<float>`).

The check only reads. It lists IndexedDB with `indexedDB.databases()` and never calls `open`, which would create the database. It asks OPFS for each directory without `create: true`, and it writes no key. Where a store can't be read (no `indexedDB.databases()`, as in Firefox before 126; OPFS refused, as in a Firefox private window; storage blocked), the browser stays on six. So does a page whose stores take longer than a second to answer.

These are never redirected, whatever the profile:

- tray links: `/join/…`, `/controller/…`, `/tray/…` and `?tray=`;
- Electron: `/electron` and `?runtime=electron-overlay`;
- Cherry: `?cherry`;
- cloud: `?runtime=hosted-leader` (cloud-core's headless leaders) and `?connect=1` (the `/cloud` dashboard's provider login);
- six's launchers: `?bridge`, `?bridgeToken` and `?role` (the CLI and Sliccstart), and `?slicc=leader&ext=…` (the extension's leader tab);
- `?six`, the way to stay on six in a new browser;
- seven's own `/7/` and `/os/`, so a routing mistake can't loop;
- every other origin: the extension's pages, localhost, staging.

**Reading the flag.** The check adopts the cached `/api/flags` answer first, as boot does (`initFeatureFlagsFromRemoteCache`), and resolves the flag from that: a local override while the flag is user-toggleable, then the cached answer, then the bundled default. If that says off, the browser stays on six and nothing waits on the network. If it says on, the check reads `/api/flags?float=standalone` once itself, without caching the answer, because a new browser usually has no cache and the worker's `"off"` has to reach it. So the worker's `"off"` reaches a new browser at once, and its `"on"` only through the cache six's own boot writes, on a later load. Turning the redirect on is the bundle's job. It reads only after the profile check found nothing, so a six profile never waits on it. When the read fails or takes longer than 2 s, the reading before it stands.

**Dark until the final release** (upgrade plan rev 5, "Cutover order"). The bundled default is off, production's `FEATURE_FLAGS` `base` is `"off"` and staging's is `"on"`. Staging's origin isn't www, so the redirect itself only runs on www. While the bundle says off, a new browser on www boots six exactly as before, with no `/api/flags` round trip in front of it. The flag is user-toggleable meanwhile, so QA can turn it on in a fresh browser on www without booting six, which would create a profile. Open `https://www.sliccy.ai/api/flags` and run this in the DevTools console:

```js
localStorage.setItem('slicc_feature_flags', JSON.stringify({ 'seven-default': 'on' }));
```

Then open `https://www.sliccy.ai/`: it goes to `/7/`. A local override outranks the worker's `"off"`.

The final six release turns it on in three places: `defaultValue: 'on'` and `userToggleable: false` in `core/feature-flags.ts`, and `"seven-default": "on"` in production's `FEATURE_FLAGS` `base`. After that, `"seven-default": "off"` there is the kill switch: a new browser whose `/api/flags` read answers within 2 s stays on six; one whose read fails still follows the bundled `on`.

## `seven-required`

SLICC 6 stops taking new prompts until the profile moves to SLICC 7 (slicc-7-upgrade plan, W1 item 2). The flag is read at call time, in the page and in the kernel worker, after `initFeatureFlagsFromRemoteCache`.

- **The composer** becomes the _Upgrade to SLICC 7_ card (`packages/webapp/src/ui/wc/wc-seven-gate.ts`). On `www.sliccy.ai` its one action, **Start the upgrade**, opens `/7/?from=six-gate` in the same tab, where seven's BIOS moves the profile in place. Anywhere else it offers **Export for SLICC 7** and names seven.sliccy.ai. The transcript, files, terminal, Settings and both exports keep working. The `seven-banner` banner is hidden while the card is up.
- **The orchestrator** refuses every new turn, whatever its source: the composer, tray followers (browser, iOS, the `slicc` CLI, the extension side panel, biscotti), crontask, scheduled tasks, webhooks, every lick, `feed_scoop`, `agent`, and reload recovery. It throws `SevenRequiredError` (`packages/webapp/src/core/seven-required.ts`) before anything is saved or queued, and a sprinkle click leaves no lick bubble. A new cone can still be created, but its first prompt is refused and shows as an error card. A turn already running finishes.
- **Followers** get a typed `user_message_ack`: `state: 'rejected'`, the human-readable `error`, and `code: 'seven-required'` (`UserMessageRejectCode` in `@slicc/shared-ts`). The leader page answers at once, before review, echo or delivery. The web follower posts an upgrade note, iOS shows `error` under the bubble, and `slicc … prompt` prints `the leader requires SLICC 7: …` and exits 1.
- **Exempt by float, whatever the flag says** (plan decision 4): `hosted-leader` (cloud-core's headless leader and the GitHub workflow float, both `node-server --hosted`, which opens `?runtime=hosted-leader`) and `cherry` (`?cherry=1`, a follower with no kernel; its leader is a cloud cone). The extension side panel is a Cherry follower too, but of www's leader tab, so that leader refuses it.

It merges dark: off in the bundle and in production `FEATURE_FLAGS`, on in staging, and `userToggleable`, so QA can turn it on per browser in production with `flags set seven-required on` and a reload (a local override outranks the remote value; the kernel follows at once, the card after the reload). The final six release flips it on: `defaultValue: 'on'` and `userToggleable: false` in `core/feature-flags.ts`, and `"seven-required": "on"` in the production `base` of `packages/cloudflare-worker/wrangler.jsonc`. After that, a `"seven-required": "off"` `base` entry in the hub's `FEATURE_FLAGS` turns it back off for every open tab at its next central refresh.

## `sliccstart-auto-install-sliccy`

Read by the final Sliccstart, not by the webapp: `packages/swift-launcher/Sliccstart/Models/RemoteFeatureFlags.swift` fetches `GET /api/flags` (no float, so the `base` profile) and reads this key. It is registered here only because `lint:dead-flags` requires every worker `FEATURE_FLAGS` key to name a registry id, hence its `unused-flag-ok` waiver and `userToggleable: false` (a browser-local override cannot reach Sliccstart).

While it is on, Sliccstart installs Sliccy automatically on supported Macs. A value outside `on`/`1`/`true` pauses the automatic installation; the window then offers the manual `www.sliccy.ai/download/sliccy.dmg` download, and re-reads the flag whenever Sliccstart becomes active. Anything unclear (offline, an HTTP error, a bad body, a missing key) counts as ON, Sliccstart's bundled default.

Production and staging `FEATURE_FLAGS` both hold it `"on"`. It merges with the final Sliccstart on 12-09, so production serves it from the moment that Sliccstart ships; setting it to `"off"` is the kill switch. After the archive, the hub in sliccy-ai serves `/api/flags`, so the switch stays available there.
