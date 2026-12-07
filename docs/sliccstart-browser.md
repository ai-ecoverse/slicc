# Sliccstart as a Browser

Two behaviors let the macOS launcher (`packages/swift-launcher/`) stand in for a
web browser: it can hold the **default web browser** role (retired: it now hands
links to Sliccy), and a launched Chrome **reopens the previous session's tabs**.
The first lives in the launcher, the second in `packages/swift-server/`.

## Default Browser Role

**Retired.** The final Sliccstart starts no SLICC browser of its own
([Retirement](../packages/swift-launcher/CLAUDE.md#retirement-the-final-sliccstart)),
so it no longer offers to take the role. Installs that already hold it hand
every link on, to Sliccy where it can run and to Chrome elsewhere.

### Registration

`Models/DefaultBrowserRegistration.swift`:

- `isDefault()` asks LaunchServices who handles `probeURL` and compares against
  `Bundle.main.bundleURL` on **resolved paths** (`matches`). The answer is
  canonicalized and may differ by a trailing slash or a `.`-component, so
  comparing `URL` values directly reports a false negative.
- `makeDefault(bundleURL:)` claims both `handledSchemes` (`http`, `https`)
  through `NSWorkspace.setDefaultApplication(at:toOpenURLsWithScheme:)` and then
  **re-reads** the role instead of trusting the absence of an error: macOS raises
  its own confirmation panel, and a user who declines leaves the handler
  unchanged with no error reported. The retired build calls it only with
  **Sliccy's** bundle URL, to hand the role over.
- Settings → Startup shows the default-browser section only while Sliccstart
  holds the role, as an explanation; it has no **Make Default** button any more.

`assemble-app.mjs` still declares the matching Info.plist keys, so an install
that holds the role keeps receiving links:

- `CFBundleURLTypes` with `http` + `https`. Keep in step with `handledSchemes`.
- `CFBundleDocumentTypes` viewer entry for `public.html` / `public.xhtml` at
  `LSHandlerRank: Alternate`.

Contract test: `packages/swift-launcher/macos-permissions.test.mjs`.

### Routing an incoming link

`Models/IncomingURLRouter.swift`, driven by
`SliccstartAppDelegate.application(_:open:)`. The launcher's `WindowGroup`
declares `.handlesExternalEvents(matching: [])`: without it SwiftUI also opens a
new launcher window for every routed link.

1. `openableSchemes` keeps `http`, `https`, and `file` (the HTML documents the
   bundle claims) and drops everything else — `javascript:`, `data:`, and app
   schemes are never forwarded.
2. **Sliccy first.** `Services.live(offer:)` asks the shared `SliccyOffer` for a
   runnable Sliccy: none on an unsupported Mac (`SliccyRelease.supports`), else
   the verified installed app, running discovery once if the window has not yet.
   The links are opened with `NSWorkspace.open(_:withApplicationAt:configuration:)`.
3. **The default-browser offer.** After the first delivery to Sliccy in a run,
   while Sliccstart still holds the role, the router calls
   `DefaultBrowserRegistration.makeDefault(bundleURL:)` with Sliccy's URL, which
   raises macOS's own "change your default web browser" panel. It is asked once
   per run, so a user who keeps Sliccstart is not asked on every click.
4. **Chrome fallback,** only where Sliccy isn't installed or can't run: no
   runnable Sliccy, or opening the links in it threw (reported through
   `LauncherErrorReport.report(.openIncomingUrl, …)`). `fallbackBrowser` picks
   Google Chrome, else the first other registered web browser that is neither
   Sliccstart nor Sliccy. With no browser at all, the link is reported, not
   swallowed.

The old path (tabs over the leader's CDP endpoint, starting a leader when none
ran) is gone: it started a new SLICC session per cold click.

Tests: `DefaultBrowserRegistrationTests`, `IncomingURLRouterTests`,
`AppDelegateLifecycleTests`. The mutating `makeDefault()` is not unit-tested —
it rewrites the real LaunchServices database and raises a modal system panel.

## Tab Session Restore

A launched Chrome reopens the tabs from the previous session, minus the SLICC
tab: its bridge token is dead by the next launch, and a second leader tab
restarts the `/cdp` eviction war that `ChromeLauncher.clearChromeSessionRestore`
exists to prevent. Chrome's own session restore therefore stays wiped and
swift-server keeps its own snapshot.

- `Sources/Browser/TabSessionStore.swift` — one JSON file per profile at
  `~/Library/Application Support/Slicc/sessions/<profile-dir>-tabs.json`, keyed
  off the user-data-dir's last path component so each profile (and therefore each
  serve port) keeps its own tab set. `sanitize` runs on **both** save and load:
  absolute `http(s)` URLs with a host only, minus SLICC surfaces (an origin in
  `hostedOrigins`, or a `bridge`/`bridgeToken` query parameter), deduplicated in
  first-seen order, capped at `maxRestoredTabs` (50). The file is user-writable
  and every surviving entry becomes a Chrome argv slot, so a `--flag`-shaped or
  `file://` entry must never survive — `buildLaunchArgs` re-sanitizes as well.
- `Sources/Browser/TabSessionRecorder.swift` — actor polling the target list
  every 5s. Polling rather than subscribing to `Target.targetInfoChanged` keeps
  this off the `/cdp` socket the webapp owns, so it cannot evict the leader's CDP
  session. A failed or non-2xx poll is dropped rather than persisted, so a
  quitting browser never erases the last good snapshot.
- **Incognito tabs are never written to disk.** `/json/list` lists an Incognito
  page with nothing to distinguish it from a normal tab (verified against
  Chrome), so the recorder reads `Target.getTargets` over the **browser** CDP
  endpoint instead and keeps only targets whose `browserContextId` matches
  `Target.getBrowserContexts`' `defaultBrowserContextId`. That field is optional
  in the protocol, so a browser that does not report it fails **closed**: the
  snapshot is skipped rather than written optimistically.
- `Sources/Browser/CDPBrowserSession.swift` — the short-lived browser-endpoint
  channel those two reads use. Chrome multiplexes browser-level clients, so this
  cannot evict anything: verified against Chrome that two browser-level clients
  plus a live page session coexist, with the page session still answering
  `Runtime.evaluate` while the browser clients poll.
- The read is bounded by `tabSnapshotReadTimeoutNanoseconds` (3s) and the socket
  is closed on expiry. `runShutdownSequence` awaits `snapshotNow()` _before_
  closing and force-killing the browser, so a browser that accepts the socket
  and then stops answering must not be able to stall shutdown — the moment the
  kill path matters most. `URLSessionWebSocketTask.receive()` has no deadline of
  its own, so the timeout lives in the recorder.
- `ChromeLaunchConfig.restoreUrls` → `buildLaunchArgs` appends them **after**
  `launchUrl`, because Chromium activates the first URL on the command line: the
  SLICC tab stays leftmost and focused (verified against Chrome 147).
- `ServerCommand` loads the snapshot before launch and starts the recorder once
  the server is up. `ShutdownContext.tabRecorder` takes the final snapshot in
  `runShutdownSequence` while CDP is still reachable — including the detach path,
  where the browser survives and the next full launch consumes the snapshot.
- Restored order follows the CDP target list, which is not left-to-right tab
  order, so tab positions are not preserved. Pinned tabs, tab groups, window
  layout, scroll positions, and per-tab back/forward history are lost as well —
  the snapshot is URLs only.

Not wired for `--serve-only` (it attaches to a browser it did not launch, so it
knows neither the profile directory nor the SLICC origin set) or for
`--electron`. **node-server has no equivalent**: this is intentionally
swift-server-only, so `packages/node-server/src/chrome-launch.ts` keeps the plain
session wipe.

Tests: `TabSessionStoreTests`, `TabSessionRecorderTests`,
`CDPBrowserSessionTests`, plus the restore-arg cases in `ChromeLauncherTests` and
the snapshot ordering case in `GracefulShutdownHandlerTests`.
