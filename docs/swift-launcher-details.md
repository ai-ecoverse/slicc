# Swift Launcher Details

Deep-reference companion to [`packages/swift-launcher/CLAUDE.md`](../packages/swift-launcher/CLAUDE.md). Extended rationale that does not fit the package guide's size budget.

## testing-swiftui-surfaces

`SliccstartTests/ViewHosting.swift` renders a view off-screen with `ImageRenderer` and returns a digest of the bitmap, so a test can assert two states **render differently** (`assertRendersDifferently`) — the only way to reach `AppListView` / `SettingsView` body branches from a unit test. Hard limits, all worked around rather than fought:

- **No interaction.** Headless SwiftUI on macOS builds no AppKit control tree and no accessibility tree, so buttons cannot be pressed. Button _actions_ are tested through the plain types they delegate to (`BrowserLaunchAction`, `TerminalLaunchDecision`, `AppRow.statusDot`, …) — keep new view logic in such a type rather than inline in a closure. The exception is `.borderless` buttons, which do materialize as `NSButton`s (`ViewHosting.hostedButtons`, used for `TraySessionRow`).
- **CI runs an older macOS than your Mac** (`macos-latest` is still macOS 15). How much of an AppKit-hosted subtree — `Table`, and anything overlaid on one — an off-screen render produces differs between them, so a render comparison that passes locally is not evidence it passes in CI. Compare only over plain SwiftUI content.
- **Vary exactly one thing per comparison.** Two states that differ in more than one way render differently whether or not the feature under test exists (a review found eight such tests). Pin everything else (`subtitleOverride:`, identical messages, an empty `Secret`), or assert the underlying rule (`AppListView.updateAffordance`, `SecretEditorSheet.validationMessage`) instead. Mutate the source and watch the test go red before trusting it.
- **`Table`, `Toggle` and `.borderless` buttons draw nothing** (`NSTableView`/`NSSwitch`-backed), so table cells, switch knobs, and anything styled by tint on a borderless button are asserted against their model types.

Views take non-injectable state as init seams for this: `AppListView(isBundledBuild:)` (the update footer is otherwise unreachable outside a packaged `.app`), `MountsSettingsView(rows:)`, `SecretsSettingsView(secrets:unlocked:selection:)` (never touches the Keychain).

**The window is a model, not a `Scene`.** An `App`'s `Scene` cannot be rendered, so anything inside `WindowGroup` is untestable by construction. `SliccstartApp` is only wiring: the window's behavior is `Models/LauncherModel.swift` (launch decisions, dialogs, debug builds, update-check outcomes, the 2 s tick, leader publish/withdraw) and its content is `Views/RootView.swift`. `SliccstartAppDelegate` is the composition root, with every collaborator defaulted-but-injectable so the two quit paths (stop-everything vs detach-for-update) are testable. Tests: `LauncherModelTests`, `RootViewRenderTests`, `AppDelegateLifecycleTests`.

**Launch paths** go through `SliccProcess.SpawnServices` — resolve-binary, run-process, is-port-in-use. Injected so `launchStandalone` / `launchBrowserFollower` / `launchWithElectronApp` are testable without starting a browser or binding 5710/9222; the stub runs `/bin/sleep` in the server's place so records, pids and termination handling stay real. Tests: `SliccProcessLaunchPathTests`.

**Auto-launch is refused in the final build** (`NewSessionPolicy.live`; see the package CLAUDE.md, Retirement). Before that, **auto-launch required an installed app.** `StartupPreference.shouldAutoLaunch` is `resolveEnabled && isInstalledLocation` — a copy running from a build directory, `~/Downloads`, or Gatekeeper's translocated path never starts a browser, so a dev/CI run cannot take over the screen. The Startup tab explains the refusal.

`SliccProcess`, `SliccBootstrapper` and `AppManagementPermission` are deliberately **not `final`** — they are the app's side-effecting collaborators (spawning browsers, running git/npm, opening System Settings), and `@testable` lets a test subclass stand in.

## app-icon

Two artefacts, both written by `build-app-icon.mjs`:

- **`AppIcon.icns`** — one flat image from `packages/assets/logos/macos-icon-iOS-Default-1024x1024@1x.png`, via `sips` + `iconutil` (both ship with macOS). `CFBundleIconFile`.
- **`Assets.car`** — `actool`-compiled from `packages/assets/logos/macos-icon.icon` (Icon Composer). Adds the `NSAppearanceNameAqua` / `NSAppearanceNameDarkAqua` / `ISAppearanceTintable` icon stacks macOS 26 picks between. `CFBundleIconName`, emitted into `Info.plist` only when the compile succeeds.

`buildIconAssetCatalog` **degrades instead of throwing** on all three failure modes — the bundle still gets its `.icns`, just with no Dark/Tinted appearance: (1) `actool` absent (it lives in Xcode, not the Command Line Tools); (2) `actool` present but too old to compile the `.icon` — **the common case in CI**, whose `swift-launcher` job runs on `macos-latest` (still macOS 15 / Xcode 16.x); only `release.yml` pins `macos-26`; (3) `actool` exits 0 but writes no `Assets.car`.

So a green `swift-launcher` CI build is **not** proof the appearance variants shipped — only the `macos-26` release job produces them. Watch for `WARNING: appearance-keyed app icon skipped` if a build's icon stops adapting, and confirm what shipped with `xcrun assetutil --info <app>/Contents/Resources/Assets.car`.

A classic `AppIcon.appiconset` cannot replace the `.icon` here: `actool` honours the `appearances` key on iOS idioms only and reports macOS ones as "unassigned children", dropping them without failing the build. Per-appearance _custom artwork_ (`image-name-specializations`) exists in the `.icon` format but is authored in Icon Composer — hand-written variants of that key are silently ignored, so the macOS Tinted icon is **system-derived** from the layer artwork. Its contrast is a property of `macos-icon.icon`'s layer, not something a separate PNG can override. Tests: `build-app-icon.test.mjs`.

## widget-extension

`SliccstartWidgets.appex` (`com.slicc.sliccstart.widgets`) shows the connected instance's cones and scoops in Notification Centre / on the desktop. Views live in **`packages/swift-widgetkit`**; the launcher package owns only the `@main` bundle and build wiring — XcodeGen (`project.yml`, `SliccstartWidgets` scheme) → `stageWidgetAppex` into `Contents/PlugIns/` → `sign-and-package.sh` signs it with `SliccstartWidgets.entitlements` (sandbox + app group, no framework to embed, unlike the File Provider appex).

Capture is `Models/WidgetTrayObserver.swift`: Sliccstart holds no cone/scoop state of its own (it is a launcher; state is client-side in the leader tab and the local server is a stateless relay that cannot answer either), so it runs a small **read-only tray follower** off `leaderJoinUrl`, listens for `scoops.list`, and asks for a transcript snapshot at most every 30 s. It is **gated on the widget actually being installed** (`WidgetInstallationQuery`) — a launcher holding a WebRTC participant slot open forever to feed a tile nobody added is a bad citizen in someone else's session. Wired from `SliccstartApp`'s `leaderJoinUrl` observer, next to `FileProviderCoordinator`. Details: [`docs/widgets.md`](widgets.md#capture).

Native desktop capture is a **separate** tray follower (`Models/ComputerTrayFollower.swift`, runtime `sliccstart-computer`). It **always dials** when a leader join URL is set, advertises `capabilities.computer`, and never `exec`. First `computer.native.capture` / `.input` lazily requests Screen Recording / Accessibility (`ComputerPermissions`); JPEG frames honour maxWidth/fps and are chunked like `computer.frame`. Display choice and the points/pixels/global-points conversions live in `Models/ComputerDisplayGeometry.swift` — default the **main** display, `display` the 1-based `CGGetActiveDisplayList` index (`screencapture -D <n>`), pixels on the wire, and the display's origin applied to every injected CGEvent ([computer-protocol](computer-protocol.md#native-macos-display-geometry)). Widgets must not import this path (or WebRTC). Tests stub SCStream/CGEvent.

## packaging

- `npm run build` assembles the `.app` from pre-built artifacts; `sign-and-package.sh` is the distributable path.
- Expects `packages/swift-server/.build/release/slicc-server` to be pre-built. The webapp is **not** bundled — `assemble-app.mjs` writes an empty `Contents/Resources/slicc` marker dir.
- **`WebRTC.framework` ships next to `slicc-server`**: `sign-and-package.sh` re-signs **innermost-first** — else dyld fails and every spawned server dies as "start failed".
- Electron overlay bootstrap `dist/ui/electron-overlay-entry.js` is produced by **`@ai-ecoverse/spoon`** (`npm run build -w @ai-ecoverse/spoon`) and must be built before `assemble-app.mjs`; a `packages/spoon/**` change re-triggers this CI job.
- Packaging emits only the full `Sliccstart-<v>.zip`.

**iCloud provisioning (Developer ID app).** Sync needs an iCloud KVS entitlement backed by an _embedded_ provisioning profile — Developer ID signing alone does not authorize iCloud. `sign-and-package.sh` gates on optional **`PROVISION_PROFILE`**: unset → signs `Sliccstart.entitlements` only and `NSUbiquitousKeyValueStore` degrades to a local cache; set → embeds the profile and signs a merged file. CI exports `PROVISION_PROFILE` and `KVSTORE_IDENTIFIER` (releases ship `S8LB56P782.ai.sliccy.trays`, which the iOS follower must match). Signing contract: `macos-permissions.test.mjs`.

**Debug build creation.** `Models/DebugBuildCreator.swift` creates Electron debug builds by: (1) copying into `~/Applications/<Name> Debug.app`, (2) patching Electron fuses for remote debugging, (3) unpacking/patching `app.asar` JS checks that block CDP, (4) ad-hoc signing, (5) removing quarantine attributes. Use when an Electron app disables remote debugging in production.

## app-ordering-startup-mounts

**App ordering / browser followers / startup.** `Models/AppOrdering.swift` holds default `browserBundlePriority`/`terminalBundlePriority`; a user drag-reorder via `AppOrderStore` (UserDefaults) wins. `browserFollowerArgs(cdpPort:joinUrl:)` passes `--join=<url>` vs `--lead`; `launchBrowserFollower` flags `isFollower`. `BrowserLaunchAction` and the lead-or-attach dialog count only attachable iCloud sessions (no confirmed-unreachable `SessionReachability` verdict) — an all-dead list launches standalone with no dialog. `Models/StartupPreference.swift` launch starts the top-ordered browser (`AppOrdering.topBrowser`). Tests: `AppOrderingTests`, `StartupPreferenceTests`, `SliccProcessLaunchArgsTests`.

**Mount table (Settings → Mounts).** `Models/MountTablePreference.swift` reads a newline-separated `autoMountTable` UserDefault of `os-path:slicc-path` mappings; parsing mirrors swift-server `ServerConfig.parseMountMapping` (last-colon split, `~` expansion, dedup by target). Emitted as `--mount=<os>:<vfs>` by `standaloneBrowserArgs(cdpPort:mounts:)` and `reattachArgs(...mounts:)` (browsers only). Mapped folders are served by swift-server's `/api/hostfs` and auto-mounted by the webapp — no picker, no permission prompt. UI: `Views/SettingsView.swift` → `MountsSettingsView`. Tests: `MountTablePreferenceTests`, `SliccProcessLaunchArgsTests`. Behaviour: [`docs/mounts.md`](mounts.md#auto-mounted-host-folders-the-mount-table).

## optel

`.optelAutoInstrument(appID:)` runs once on the `WindowGroup` root (`appID = com.slicc.sliccstart`; beacons land in `helix-225321.helix_rum.cluster`). Its `error` hook only catches Objective-C `NSException`s — Swift errors are values and cannot be intercepted globally. `Models/LauncherErrorReport.swift` bridges every `do/catch` boundary in the launcher:

- `LauncherErrorReport.report(.<operation>, error)` emits an `error` checkpoint with `source = sliccstart:<operation>`. The `Operation` enum values (`sliccy-install`, `sliccy-route`, `update-check`, `update-detach`, `bootstrap`, `bootstrap-update`, `launch-standalone`, `launch-electron`, `auto-launch`, `debug-build`, `terminal-follower`, `reattach`, `secrets-unlock`, `secrets-persist`, `default-browser`, `open-incoming-url`) are a wire contract — RUM dashboards filter on these strings.
- `target` is the bridged error domain plus its description, redacted before it leaves the machine: URLs collapse to `<url>` (a join URL carries the session secret), absolute paths to `<path>` (home reveals the user name), `token`/`secret`/`password`/`key` values to `<redacted>`, whitespace collapses, and the result truncates to `maxTargetLength`.
- Add a new call site together with an `Operation` case and a `log.error` line. Never report the up-to-date outcome of an update check (`AUError.cancelled`) — that is a normal result, not a fault.
- Key controls carry stable `.accessibilityIdentifier`s so smoke tests can target them.
- `Optel.sample` no-ops until `.optelAutoInstrument` has configured a session, so reporting from a failure that happens before instrumentation mounts (or from a unit test) is safe.
- Tests: `LauncherErrorReportTests` (source contract, redaction rules, and the `AUError.cancelled` suppression).

## terminal-followers

`SliccCliLocator` resolves an executable in this order: managed `~/Library/Application Support/Sliccstart/bin/slicc`, the repository's local `make build` output, its architecture-specific `make dist` output, then `/usr/local/bin`, `~/.local/bin`, `/opt/homebrew/bin`. The CLI is never bundled in `Sliccstart.app`.

If none is found, the launcher asks before downloading the current Darwin release from `https://www.sliccy.ai/download/slicc-cli/darwin-<arch>`, validates its Developer ID Application signature and release team identifier (`S8LB56P782`) before making it executable or running `--version`, then atomically installs it in the managed location. A successful terminal launch exposes that managed binary through `~/.local/bin/slicc`; the best-effort symlink step preserves regular files and unrelated user symlinks, and only re-points stale links under Sliccstart's own Application Support root.

Release Darwin binaries are signed and notarized, but a bare Mach-O gets no stapled ticket — see [`docs/pitfalls.md`](pitfalls.md) § "Downloaded `slicc` CLI" for why Sliccstart neither strips quarantine nor trusts `spctl`.

## icloud-sync

`SessionReachability` follows bounded supersede chains — the `successor-version` `Link` header (`SupersedeLink`, #1957) first, then the 308's `Location`, then the `TRAY_SUPERSEDED` body — so a hop survives a body shape this build does not model. `URLSession` never follows the 308 itself (`NoRedirectDelegate`), which keeps the four-second budget per hop and the `json=true` on every request. Only a terminal HTTP 200 with `leader.connected == true` is live. Replacement URLs stay private.

- **Producer** — `SliccstartApp` publishes non-nil `leaderJoinUrl`, withdraws when cleared, and refreshes every 4 hours. Clean quit withdraws; update/detach does not because the browser survives and relaunch republishes.
- **Consumer** — `AppListView` probes remote rows on section appearance/store reload and stably sorts live/unprobed first. Unreachable rows use `icloud.slash`, `· not responding`, 0.55 opacity, and disable Attach/Follow, not Copy; local rows skip probing. Remote Follow passes a join URL override; Attach-browser uses `launchBrowserFollower`. The browser-row lead-or-attach flow counts only attachable sessions (`TraySessionPresentation.attachableSessions`: no confirmed-unreachable verdict; unprobed still counts so a slow probe never hides a live session) — when every advertised session is unreachable the row launches standalone with no dialog, and the dialog's attach buttons drop dead sessions live as verdicts land. Clicking a browser row re-probes so those verdicts stay fresh while the dialog is open.

### Keeping the advertised join URL true

`startLeaderProbe` is _discovery_: it stops for good the moment a join URL lands. But the tray is minted by the browser, and a tab that reloads or has its tray superseded mints a new one — after which the discovered URL names a tray with no leader on it. While that URL is still missing, `TrayStatusProbe` keeps a 1.5s gap for a tray that is up and still minting (`200`). A `503` (no lick client) or a transport error doubles the gap up to 30s, and that pace carries across the outer rounds, so an unavailable tray does not stay at ~40 requests a minute. Two beats keep the advertisement honest, and neither is optional:

- **`SliccProcess.startLeaderJoinUrlWatch()`** (`SliccProcess+LeaderJoinUrl.swift`, 60 s) re-reads `/api/tray-status` and adopts a changed URL via `refreshLeaderJoinUrl`. `RootView`'s `onChange` publishes the new one, and `LauncherModel.leaderJoinUrlChanged(_:previous:)` withdraws its predecessor — sessions are keyed by `SHA256(joinUrl)`, so a re-mint otherwise _adds_ a row and the device advertises a dead session until the 12 h TTL sweeps it. A failed probe never clears a known URL: a transient miss and "the tray is gone" are the same answer over HTTP, and losing the browser is `clearLeaderIfNoBrowserRunning`'s job. The loop idles (no HTTP) while no leader browser runs, so a leader started later is picked up without a restart.
- **`LauncherModel.republishLeaderSession()`** (4 h, well inside the TTL) re-reads the tray _before_ stamping `lastSeenAt`, and publishes nothing when the leader does not answer. Stamping the cached URL made the beat a liar twice over: it kept a superseded tray advertised, and — since a `Timer` fires on any run-loop tick it gets, including a dark wake on a sleeping Mac — it kept re-floating the session of a machine whose lid had been shut for hours, so it never aged out. The other device's `SessionReachability` probe then correctly reported "not responding" for a session this Mac was still swearing to.

The symptom that found this: a live leader on one Mac showing as "not responding" in the iOS follower's iCloud list while `Sliccstart --list-sessions` reported a `lastSeenAt` minutes old. The one-way session id is what makes it diagnosable without revealing a secret — `shasum -a 256` of the live `/api/tray-status` `joinUrl` either matches the advertised `id` or it does not.

- **Security** — secret-bearing join URLs sync only through same-Apple-ID, encrypted iCloud KVS. `TraySessionLauncherTests` covers row state and Follow.

## finder-file-provider

macOS Finder integration mirrors the iOS Files.app mount: `SliccFileProvider.appex` (`NSFileProviderReplicatedExtension`) exposes the leader VFS under Locations as "Sliccy". Provider logic lives in **`packages/swift-traykit`** (`SliccTrayVFS`) and is shared with the iOS follower appex.

- **Build** — SPM cannot emit `.appex` bundles, so `packages/swift-launcher/project.yml` (XcodeGen) defines the extension target; `assemble-app.mjs` runs `xcodebuild` and `stageFileProviderAppex` copies the product into `Contents/PlugIns/` **with an appex-local `WebRTC.framework`**. The binary links `@rpath/WebRTC.framework/WebRTC` with rpaths `@executable_path/../Frameworks` and `@executable_path/../../../../Frameworks` (host `Contents/Frameworks`). slicc-server needs the same framework at `Contents/Resources` (`@loader_path`); a sandboxed File Provider cannot load that copy. Missing the nested framework makes fileproviderd fail with `extensionKit error 2` / "A connection to the extension could not be made," and Finder shows _"Sliccstart encountered an error. Items may be out of date."_
- **Icon** — Finder Locations uses the _appex_ icon, not the host's. `stageFileProviderAppex` copies the host `AppIcon.icns` into the appex `Resources/` and `Info.plist` sets `CFBundleIconFile=AppIcon`. Without it the sidebar is a generic document glyph.
- **Credentials** — when `leaderJoinUrl` is set, `FileProviderCoordinator` writes the join URL into the team-prefixed app group (`S8LB56P782.com.slicc.sliccstart.fileprovider`) as a 0600 file (`Library/Application Support/slicc-tray-credentials/join-url`). macOS cannot put `keychain-access-groups` on the appex: that restricted entitlement needs an appex-specific Developer ID profile (the host profile is `com.slicc.sliccstart`), and AMFI otherwise refuses spawn (`No matching profile found` / POSIX 163 / extensionKit error 2). iOS still uses the keychain. Tray id is `SyncedTraySession.identifier(forJoinUrl:)`.
- **Domain lifecycle** — `FileProviderDomainLifecycle` (shared) registers `slicc-vfs` with `supportsSyncingTrash=false` (the leader VFS has no trash; FPFS otherwise asks the appex to materialize one). It re-adds domains stuck at `userEnabled=false` (from before `NSExtensionFileProviderSupportsEnumeration`) or still carrying the default trash flag, and withdraws on clean quit (not on update/detach). Settings → Startup toggles Finder integration (`fileProvider.finderEnabled`).
- **Signing** — appex is App Sandbox + `network.client` / `network.server` (WebRTC ICE) with its own entitlements and **no** `keychain-access-groups`; `sign-and-package.sh` signs the nested `WebRTC.framework`, then the appex, then the outer app. User enablement is still required once in System Settings → Login Items & Extensions → File Provider.
- **Limits** — mount is live only while a leader is up; `FileProviderFSClientPool` maps outages to `serverUnreachable`. `readBinaryFile` is all-in-memory today — large Finder drags may need streaming later.
- **Coverage** — `FileProviderCoordinatorTests`, `stage-file-provider-appex.test.mjs`, plus swift-traykit tests.

### Headless CLI (`Sliccstart --list-sessions`)

The iCloud store is readable only by this signed, iCloud-entitled binary, so the Go `slicc` CLI shells out to a subcommand parsed in `main.swift` before the SwiftUI app boots (`TraySessionCLI.parse` returns `nil` for a normal launch). `--list-sessions` prints active sessions as JSON, metadata only (`joinUrl` redacted). `--reveal-urls` adds `joinUrl` behind a consent gate: a remembered "Always" (`UserDefaults`, keyed by caller code-signing id / path) wins; else an `NSAlert` (Deny / Allow Once / Always Allow / Always Deny) shows in a GUI session and a headless/SSH caller is denied (exit 3). Pure logic in `Models/TraySessionCLI.swift` is unit-tested (`TraySessionCLITests`); untestable glue (NSAlert, `getppid`/`proc_pidpath`/`SecCode`, store read) sits in `TraySessionCLIRunner`. Caller identity is spoofable, so redaction-by-default is the real control and the dialog a speed bump.

### Headless CLI (`Sliccstart --computer-follow` / `--computer-preflight`)

Parsed in `main.swift` right after the `--list-sessions` check and before the
SwiftUI app boots (`ComputerFollowCLI.parse` returns `nil` for a normal launch).
It exists because `slicc <join-url> follow --computer` needs this Mac's screen
and the Go CLI cannot take it — `CGO_ENABLED=0` puts ScreenCaptureKit and
CGEvent out of reach, and TCC would attribute a bare binary's grant to the
terminal that launched it rather than to SLICC (issue #3260).

- `--computer-follow <join-url> [--pair <token>]` runs **only**
  `ComputerTrayFollower` against that URL: no menu bar, no widget observer, no
  window. `NSApplication` is set to `.accessory` — still a GUI app as far as TCC
  and ScreenCaptureKit are concerned, but with no Dock tile; `.prohibited` would
  suppress the very prompts this detour exists for. Its stdout is a protocol
  the CLI reads line by line: `SLICC_COMPUTER_FOLLOW_READY` **at once** (this
  build knows the flag — an older launcher ignores it and boots its GUI, never
  exiting), `SLICC_COMPUTER_FOLLOW_ATTACHED` once the channel is open and
  `hello` sent (from `ComputerTrayFollower.onConnected`), or
  `SLICC_COMPUTER_FOLLOW_FAILED <reason>` and exit 1 when attaching fails for
  good (`onGaveUp`: the first `start()` does not retry; a later drop ends in
  `didGiveUp`). Ready is deliberately not attached — conflating them first
  reported a launcher as healthy before it had reached anyone. SIGTERM/SIGINT
  stop the follower so the leader sees a clean departure; a **kqueue watch on
  the parent pid** ends it too, because a SIGKILLed or crashed CLI never sends
  that SIGTERM and closing stdout does not stop a process that never writes.
- `--pair <token>` rides to the leader on `hello.pairId`, which folds this
  follower and the CLI into one roster entry carrying both `exec` and
  `computer`. Menu-bar launches send no token and stand on their own.
- `--computer-preflight [--json]` raises both TCC prompts up front and reports
  the grant state (`{"accessibility":…,"screenRecording":…}` with `--json`,
  which is what `internal/computer.Grants` decodes). Exit 0 when both are
  granted, 3 otherwise. The CLI runs it at `follow --computer` startup so the
  first prompt lands while the human is still at the terminal rather than
  mid-turn.
- A malformed invocation **exits** (code 2) rather than falling through to the
  GUI: booting the menu-bar app would be indistinguishable, from the CLI's side,
  from an outdated launcher, and the user would be told to update a Sliccstart
  that is already current. Only `http(s)` join URLs are accepted — a launcher
  whose whole job is granting screen access should not dial an arbitrary string.

Pure logic in `Models/ComputerFollowCLI.swift` is unit-tested
(`ComputerFollowCLITests`); the untestable glue (NSApplication, the run loop,
the live permission probes) sits in `ComputerFollowCLIRunner`.

**Preflight run by hand tells you nothing.** `Sliccstart --computer-preflight
--json` invoked straight from a terminal answers
`{"accessibility":false,"screenRecording":false}` and draws no dialog, however
well-granted the machine is: TCC attributes the check to the _responsible_
process — the terminal — not to the bundle, the same attribution problem
`packages/slicc-cli/internal/computer/computer.go` documents for the CLI itself.
Preflight output is only meaningful when the Go CLI spawns it.

**`capabilities.computer` is derived, never asserted (#3387).**
`ComputerTrayFollower` builds its `hello` from `ComputerPermissions.grants()`
through `Models/ComputerCapabilityAdvertisement.swift`, so a Mac whose Screen
Recording grant is missing or revoked does not claim native capture and the
leader's `computer add ssh` reaches the `screencapture` + `cliclick` tray-exec
fallback instead of picking a native backend that can only error. TCC has no
change notification, so a grant watch re-reads both grants every
`ComputerGrantWatch.intervalSeconds` while the channel is open and re-sends
`hello` when either flips — the leader's `handleFollowerHello` overwrites
`peerCapabilities` and re-notifies the follower-selection sites, which is what
makes a box ticked mid-session land without a reconnect. Accessibility gates
input rather than capture and the wire has one boolean, so it travels in the
MOTD, which the leader already shows beside a roster entry. The watch is
injectable (`ComputerGrantTick`) so tests drive beats instead of sleeping.

The leader folds on the shared `hello.pairId`, not on the capability: an
ungranted launcher advertising `computer: false` still folds into its CLI's
roster entry (`resolveFollowerPairs` in
`webapp/src/scoops/tray-leader/follower-pairing.ts`), but lends it no capture —
the entry reads `[ssh]` only, so `add ssh` reaches the `screencapture`
fallback. The folded launcher's MOTD survives as the entry's `computerMotd`,
printed on its own line under the CLI's MOTD in `host` and `ssh --list`, which is
how a missing Screen Recording or Accessibility grant stays readable once the
launcher is off the roster. A refused `hello` (the channel's `send` returned
false) is not cached as advertised, so the next watch beat retries it.

The menu-bar (GUI) Sliccstart sends no `pairId` — no CLI minted one for it — so
beside a plain `slicc … follow` it is still a second roster row.

**Dev-build caveat:** TCC keys a grant to the code signature, so an ad-hoc
re-signed local build re-prompts on every rebuild. Released, Developer
ID-signed Sliccstart builds keep the grant across CLI restarts and updates.

## updates

`Models/UpdateCheckStatus.swift` is the footer's report on the last check (`idle`, `checking`, `upToDate`, `noInstallableRelease`, `translocated`, `rateLimited(until:)`, `failed(message)`). `AppUpdater` hands every failure to a callback and otherwise only publishes a downloaded bundle, so without this a rate-limited or asset-less check was indistinguishable from "never checked" and the footer just kept offering "Check for Updates". `AUError.cancelled` maps to `upToDate` (that is how `findViableUpdate` says "nothing newer"); `AppUpdater.Error.noValidUpdate` to `noInstallableRelease`.

`AppUpdater` stages its download next to `Bundle.main.bundleURL` before it ever hits the network, so a translocated launch (Gatekeeper copies an unmoved, quarantined `.app` to a read-only synthetic volume under `.../T/AppTranslocation/...`) fails every check with Cocoa's `NSFileWriteVolumeReadOnlyError`; that specific code maps to `translocated` instead of the raw OS error text so the footer tells the user to move the app to `/Applications`.

`Models/TolerantGithubReleaseProvider.swift` tolerates release-naming drift in the `ai-ecoverse/slicc` release history. It also filters out releases lacking an installable macOS asset (`Sliccstart-<version>.zip`/`.tar`), so `AppUpdater` falls back to the newest release that actually ships a binary (needed now that native artifacts are conditionally built). Because the repo releases many times a day while the macOS artifact is built only on `packages/swift-launcher/**` changes, the newest installable release routinely sits beyond the default 30-release page: the provider requests `per_page=100` and follows the RFC 8288 `Link: rel="next"` chain (same host, HTTP(S) only) until a page yields a viable release or reaches `currentVersion` — the release the running build came from, since nothing older can ever be an update.

**GitHub rate limits.** Anonymous API calls share 60/hour per IP, so behind a VPN or corporate NAT other people's traffic routinely exhausts the budget. `Models/GitHubRateLimit.swift` honours GitHub's headers: on a 403/429, `retry-after` wins, otherwise `x-ratelimit-remaining: 0` waits for `x-ratelimit-reset`, and a 429, an exhausted 403 with no future reset, or a 403 whose JSON `message` names a rate limit (secondary limits may send neither header) waits at least 60 s. A 2xx response that spent the last request (`remaining: 0`) also blocks until the reset, and a 403 with no rate-limit signal stays an ordinary `badServerResponse`. A limited response throws `GitHubRateLimitedError(retryAfter:)`, which maps to `UpdateCheckStatus.rateLimited(until:)` ("Update Check Rate-Limited"; the tooltip gives the time and suggests `GH_TOKEN`) and is not sent to `LauncherErrorReport`. The provider's `GitHubRateLimitGate` remembers the furthest wait seen (overlapping checks can finish out of order), so any check before then fails locally without a request. ETag/`If-None-Match` revalidation is deliberately not used: the releases pages are too large for `URLCache` to keep.

"Reached" is not "saw an older tag": `/releases` is creation-ordered, so a backport published after a newer release, or a non-semver tag decoding to `Version.null`, would otherwise stop page one and hide the installable release further back. `hasReached(_:on:)` therefore stops only when the page carries the running build's own version or when every _parsed_ release on it is older, ignoring unparsable tags. `maxReleasePages` is only a loop guard for a host whose `Link` chain never terminates, not the intended stop. `currentVersion` defaults to `Bundle.main.version` (the same value `AppUpdater` compares against) and `fetchPage` injects a stub transport; both are pinned in tests because the XCTest host bundle's version is unrelated to the release history.

`Models/LaunchRecordStore.swift` persists a `PersistedLaunchRecord` JSON (servePort, CDP port, electronAppPath, target name, target type, joinUrl, bridgeToken) at `~/Library/Application Support/Sliccstart/launch-records.json`, plus `CDPLiveProbe` for liveness checks via `/json/version`. No PID is stored — process identity isn't needed for reattach because the CDP port answering `/json/version` is what decides whether the previous browser is still alive. The `bridgeToken` is persisted because the surviving browser tab carries it in its launch URL (`?bridgeToken=<token>`); reattach re-forwards the same token so the re-spawned `--serve-only` slicc-server keeps gating `/cdp` against the secret the tab already has, instead of a freshly-minted static one. Legacy records carrying a `staticRoot` key still decode; the extra key is ignored, and a missing `bridgeToken`/`joinUrl` key loads as nil.

Reattach also has to recover `leaderJoinUrl`, because that single value gates every Electron/terminal row (`isLeaderReady()`) and all iCloud session advertising. `reattach` therefore calls `startLeaderProbe` — **after** `spawn` has registered the launch record, not before. The probe loop's per-round decision is the pure `SliccProcess.leaderProbeStep`: it probes while a `chromiumBrowser` record is live, stops once a join URL lands or a record it had already seen goes away, and — the part that matters here — _waits_ (bounded by `leaderProbeRecordWaitRounds` × `leaderProbeRecordWaitDelay`, ~6 s) for a record that has never appeared yet. `reattachPersistedRecords` is nonisolated `async`, so the probe's first main-actor hop can beat the record insertion; treating that as terminal left `leaderJoinUrl` nil for the entire session after a smooth update, which showed up as every desktop app stuck on "Start a browser first" with a perfectly healthy leader. Tests: `SliccProcessLeaderProbeTests`.

Update test map: `UpdateHostConfigurationTests` (`--update-host`/`SLICC_UPDATE_HOST` resolution), `ReleaseAssetFilterTests` + `ReleaseFetchPaginationTests` (asset filtering and the `Link`-chain page walk), `UpdateCheckStatusTests` (footer status mapping incl. `translocated` and `AUError.cancelled`→`upToDate`), `GitHubRateLimitTests` (header parsing, the gate, `rateLimited` status), `AgentActivityProbeTests` (the 1 s fail-open probe gating restart), and `UpdateCheckIntegrationTests` (real GitHub API — needs `GH_TOKEN` from `${{ github.token }}` in `ci.yml`).
