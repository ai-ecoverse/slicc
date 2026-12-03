import AppKit
import AppUpdater
import SwiftUI
import XCTest

@testable import Sliccstart

/// The retired window's faces, and the PNGs the PR review uses.
///
/// Each phase must reach the screen (`assertRendersDifferently` on a single
/// varied input). With `SLICCSTART_SNAPSHOT_DIR` set — CI sets it and uploads
/// the folder as the `sliccstart-screenshots` artifact — every face is also
/// written in light and dark, so the screens can be reviewed without running
/// a locally built Sliccstart.
@MainActor
final class SliccstartRetiredViewTests: XCTestCase {
    private var suite: String!
    private var flag = true
    private var installedApps: [URL] = []
    private var appsExist = true
    private var installResult: Result<URL, Error> = .success(URL(fileURLWithPath: "/Users/test/Applications/Sliccy.app"))
    private var installSuspends = false
    private var sliccstartIsDefault = false

    override func setUp() async throws {
        suite = "sliccstart.tests.retired-view.\(UUID().uuidString)"
        flag = true
        installedApps = []
        appsExist = true
        installResult = .success(URL(fileURLWithPath: "/Users/test/Applications/Sliccy.app"))
        installSuspends = false
        sliccstartIsDefault = false
    }

    override func tearDown() async throws {
        UserDefaults.standard.removePersistentDomain(forName: suite)
    }

    private func retirement(supported: Bool = true) -> SliccstartRetirement {
        var route = SliccyAppRoute.Services()
        route.discover = { [self] in installedApps }
        route.exists = { [self] _ in appsExist }
        route.validate = { SliccyApplication(url: $0, version: SliccyRelease.version) }
        route.launch = { _ in true }
        route.isRunning = { _ in true }
        let offer = SliccyOffer(
            defaults: UserDefaults(suiteName: suite)!,
            osVersion: .init(majorVersion: supported ? 26 : 15, minorVersion: 4, patchVersion: 0),
            isAppleSilicon: true,
            openURL: { _ in false },
            appRoute: SliccyAppRoute(services: route),
            install: { [self] progress in
                await progress("Downloading Sliccy \(SliccyRelease.version)…")
                if installSuspends { try await Task.sleep(nanoseconds: 60_000_000_000) }
                return try installResult.get()
            }
        )
        return SliccstartRetirement(
            offer: offer,
            autoInstallEnabled: { [self] in flag },
            openURL: { _ in
                XCTFail("rendering must never open a browser")
                return false
            },
            isSliccstartDefaultBrowser: { [self] in sliccstartIsDefault },
            makeDefaultBrowser: { _ in false }
        )
    }

    typealias Face = (name: String, retirement: SliccstartRetirement, sessions: [AppTarget])

    /// Drives one retirement into each face and hands it to `body` while it
    /// is in that state (the installing one is cancelled afterwards).
    private func eachFace(_ body: (Face) async throws -> Void) async throws {
        installedApps = [URL(fileURLWithPath: "/Applications/Sliccy.app")]
        sliccstartIsDefault = true
        let installed = retirement()
        await installed.begin()
        try await body(("retired", installed, []))

        let opened = retirement()
        await opened.begin()
        await opened.offer.openInstalledApp()?.value
        try await body(("retired-after-open", opened, []))

        let running = retirement()
        await running.begin()
        try await body(("retired-running-session", running, [chrome()]))

        installedApps = []
        sliccstartIsDefault = false
        installSuspends = true
        let installing = retirement()
        let task = Task { await installing.begin() }
        for _ in 0..<10_000 where installing.offer.installStatus != Self.downloading {
            await Task.yield()
        }
        XCTAssertEqual(installing.offer.installStatus, Self.downloading)
        try await body(("retired-installing", installing, []))
        installing.offer.cancelInstallation()
        await task.value
        // Only now: the suspended install may still be about to read it.
        installSuspends = false
        try await body(("retired-not-installed", installing, []))

        installResult = .failure(SliccyInstallError.invalidDownload)
        let failed = retirement()
        await failed.begin()
        try await body(("retired-failed", failed, []))

        flag = false
        let paused = retirement()
        await paused.begin()
        try await body(("retired-paused", paused, []))

        let browser = retirement(supported: false)
        await browser.begin()
        try await body(("browser", browser, []))
    }

    private static let downloading = "Downloading Sliccy \(SliccyRelease.version)…"

    private func chrome() -> AppTarget {
        let icon = NSImage(size: NSSize(width: 16, height: 16))
        icon.lockFocus()
        NSColor.systemBlue.setFill()
        NSRect(x: 0, y: 0, width: 16, height: 16).fill()
        icon.unlockFocus()
        return AppTarget(
            id: "/Applications/Google Chrome.app",
            name: "Google Chrome",
            path: "/Applications/Google Chrome.app",
            executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            type: .chromiumBrowser,
            icon: icon,
            debugSupport: .unknown,
            isDebugBuild: false,
            originalAppPath: nil,
            bundleId: "com.google.Chrome"
        )
    }

    func testEveryPhaseIsAFaceOfItsOwn() async throws {
        var phases: [SliccstartRetirement.Phase] = []
        var digests: [String] = []
        try await eachFace { face in
            phases.append(face.retirement.phase)
            digests.append(
                ViewHosting.digest(
                    of: SliccstartRetiredView(retirement: face.retirement, runningSessions: face.sessions),
                    width: 340,
                    height: 560
                ))
        }
        XCTAssertEqual(
            phases,
            [
                .installed, .installed, .installed, .installing(Self.downloading), .notInstalled,
                .failed(SliccyInstallError.invalidDownload.localizedDescription), .paused, .unsupported,
            ]
        )
        XCTAssertEqual(Set(digests).count, digests.count, "each face must say something of its own")
    }

    func testTheDefaultBrowserOfferAppearsOnlyWhileSliccstartHoldsTheRole() async {
        installedApps = [URL(fileURLWithPath: "/Applications/Sliccy.app")]
        let notDefault = retirement()
        await notDefault.begin()
        sliccstartIsDefault = true
        let isDefault = retirement()
        await isDefault.begin()

        ViewHosting.assertRendersDifferently(
            SliccstartRetiredView(retirement: notDefault),
            SliccstartRetiredView(retirement: isDefault),
            width: 340,
            height: 560
        )
    }

    func testAFailedBrowserOpenIsShown() async {
        let quiet = retirement(supported: false)
        let failing = SliccstartRetirement(
            offer: quiet.offer,
            autoInstallEnabled: { true },
            openURL: { _ in false },
            isSliccstartDefaultBrowser: { false },
            makeDefaultBrowser: { _ in false }
        )
        failing.openInBrowser()
        XCTAssertTrue(failing.linkOpenFailed)

        ViewHosting.assertRendersDifferently(
            SliccstartRetiredView(retirement: quiet),
            SliccstartRetiredView(retirement: failing),
            width: 340,
            height: 560
        )
    }

    /// Writes the review screenshots when `SLICCSTART_SNAPSHOT_DIR` is set.
    func testWritesTheReviewScreenshots() async throws {
        let directory = ProcessInfo.processInfo.environment["SLICCSTART_SNAPSHOT_DIR"].map { URL(fileURLWithPath: $0) }
        if let directory {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        let updater = AppUpdater(owner: "ai-ecoverse", repo: "slicc", releasePrefix: "Sliccstart")
        try await eachFace { face in
            for (label, appearance) in [("light", NSAppearance.Name.aqua), ("dark", NSAppearance.Name.darkAqua)] {
                let window = RetiredWindowPreview(retirement: face.retirement, sessions: face.sessions, updater: updater)
                let shots = await Snapshot.render(window, width: 340, appearance: appearance, title: "Sliccstart")
                XCTAssertFalse(shots.isEmpty, "\(face.name) \(label) rendered nothing")
                guard let directory else { continue }
                for (method, png) in shots {
                    try png.write(to: directory.appendingPathComponent("\(face.name)-\(label)-\(method).png"))
                }
            }
        }
    }
}

/// The window as Sliccstart shows it: the retired screen over the footer.
private struct RetiredWindowPreview: View {
    let retirement: SliccstartRetirement
    let sessions: [AppTarget]
    @ObservedObject var updater: AppUpdater

    var body: some View {
        VStack(spacing: 0) {
            SliccstartRetiredView(retirement: retirement, runningSessions: sessions)
            Spacer(minLength: 0)
            Divider()
            HStack {
                UpdateButton(
                    appUpdater: updater,
                    updateCheckStatus: .upToDate,
                    hasRecentAgentActivity: false,
                    isBundledBuild: true,
                    onCheckForUpdates: {},
                    onUpdate: nil,
                    onBeginUpdate: {}
                )
                Spacer()
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
        }
        .frame(width: 340)
    }
}

/// Off-screen PNGs of a view, by three methods, because each one drops
/// something on some macOS versions: `ImageRenderer` skips AppKit-backed
/// controls, and `cacheDisplay` can skip SwiftUI layers. Review picks the one
/// that shows the whole screen.
@MainActor
private enum Snapshot {
    static func render(_ view: some View, width: CGFloat, appearance: NSAppearance.Name, title: String) async -> [(String, Data)] {
        let scheme: ColorScheme = appearance == .darkAqua ? .dark : .light
        let root =
            view
            .environment(\.colorScheme, scheme)
            // As the user sees it: the front window, so prominent buttons
            // carry the accent color instead of the inactive gray.
            .environment(\.controlActiveState, .key)
            .background(Color(nsColor: .windowBackgroundColor))
        var shots: [(String, Data)] = []

        _ = NSApplication.shared
        let host = NSHostingView(rootView: root)
        host.appearance = NSAppearance(named: appearance)
        let window = KeyPreviewWindow(
            contentRect: NSRect(x: -10_000, y: -10_000, width: width, height: 600),
            styleMask: [.titled, .closable, .miniaturizable],
            backing: .buffered,
            defer: false
        )
        window.title = title
        window.appearance = NSAppearance(named: appearance)
        window.isReleasedWhenClosed = false
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        let fitted = host.fittingSize
        window.setContentSize(NSSize(width: width, height: max(fitted.height, 120)))
        window.orderFrontRegardless()
        NotificationCenter.default.post(name: NSWindow.didBecomeMainNotification, object: window)
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: window)
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI commit a frame before it is read back.
        try? await Task.sleep(nanoseconds: 300_000_000)
        host.display()
        if let png = cache(host) { shots.append(("content", png)) }
        if let frame = host.superview, let png = cache(frame) { shots.append(("window", png)) }
        window.orderOut(nil)
        window.close()

        let renderer = ImageRenderer(content: root.frame(width: width))
        renderer.scale = 2
        if let image = renderer.nsImage, let png = encode(image) { shots.append(("imagerenderer", png)) }
        return shots
    }

    private static func cache(_ view: NSView) -> Data? {
        let bounds = view.bounds
        guard bounds.width > 0, bounds.height > 0,
            let rep = NSBitmapImageRep(
                bitmapDataPlanes: nil, pixelsWide: Int(bounds.width * 2), pixelsHigh: Int(bounds.height * 2),
                bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false,
                colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)
        else { return nil }
        rep.size = bounds.size
        view.cacheDisplay(in: bounds, to: rep)
        return rep.representation(using: .png, properties: [:])
    }

    private static func encode(_ image: NSImage) -> Data? {
        guard let tiff = image.tiffRepresentation, let bitmap = NSBitmapImageRep(data: tiff) else { return nil }
        return bitmap.representation(using: .png, properties: [:])
    }
}

/// A test process is never the active app, so its windows are never key and
/// AppKit draws them inactive. The screenshots show the window as it is used.
private final class KeyPreviewWindow: NSWindow {
    override var isKeyWindow: Bool { true }
    override var isMainWindow: Bool { true }
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { true }
}
