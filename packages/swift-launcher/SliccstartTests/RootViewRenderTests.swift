import AppKit
import AppUpdater
import SliccTrayFollower
import SliccTraySession
import SliccWidgetKit
import SwiftUI
import XCTest

@testable import Sliccstart

/// The launcher window, which used to be a `Group` inside `SliccstartApp`'s
/// `WindowGroup` and therefore unrenderable (an `App`'s `Scene` is not a
/// `View`). Now it is `RootView`: the retired screen over the update footer.
@MainActor
final class RootViewRenderTests: XCTestCase {
    private var container: URL!
    private var suiteName: String!

    override func setUp() async throws {
        container = URL(fileURLWithPath: NSTemporaryDirectory())
            .appendingPathComponent("root-view-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: container, withIntermediateDirectories: true)
        suiteName = "sliccstart.tests.rootview.\(UUID().uuidString)"
    }

    override func tearDown() async throws {
        try? FileManager.default.removeItem(at: container)
        UserDefaults.standard.removePersistentDomain(forName: suiteName)
    }

    /// `scanApps` returns the same targets the model is seeded with: the App
    /// Management permission probe settles asynchronously, and `RootView`
    /// rescans when it does — a stub that returned `[]` would wipe the seed
    /// mid-render and quietly turn every comparison into "empty vs empty".
    private func model(
        process: SliccProcess = SliccProcess(),
        targets: [AppTarget] = []
    ) -> LauncherModel {
        let model = LauncherModel(
            process: process,
            sessionStore: TraySessionSyncStore(
                backend: InMemoryKeyValueBackend(),
                deviceId: "this-device",
                deviceName: "This Mac"
            ),
            fileProviderCoordinator: FileProviderCoordinator(
                defaults: UserDefaults(suiteName: suiteName)!
            ),
            widgetTrayObserver: WidgetTrayObserver(
                publisher: WidgetSnapshotPublisher(
                    store: WidgetSnapshotStore(appGroup: "test") { [container] _ in container! },
                    minimumInterval: 0
                ),
                installation: WidgetInstallationQuery { false },
                makeConnector: { _ in InertConnector() }
            ),
            computerTrayFollower: ComputerTrayFollower(
                makeConnector: { _ in InertConnector() },
                makeCapturer: { StubCapturer() },
                permissions: ComputerPermissions(probe: .alwaysGranted),
                eventSink: RecordingEventSink()
            ),
            updateChecking: .init(check: { _, _ in }, isUpdateReady: { false }),
            scanApps: { _ in targets },
            checkInstallation: { _ in .installed },
            makeDebugBuild: { path, _ in path },
            isBundledBuild: { false },
            startupLaunchEnabled: { false },
            savedBrowserOrder: { [] }
        )
        model.targets = targets
        return model
    }

    private func retirement(supported: Bool = true) -> SliccstartRetirement {
        var route = SliccyAppRoute.Services()
        route.discover = { [] }
        return SliccstartRetirement(
            offer: SliccyOffer(
                defaults: UserDefaults(suiteName: suiteName)!,
                osVersion: .init(majorVersion: supported ? 26 : 15, minorVersion: 0, patchVersion: 0),
                isAppleSilicon: true,
                openURL: { _ in
                    XCTFail("Rendering must never open a browser")
                    return false
                },
                appRoute: SliccyAppRoute(services: route),
                install: { _ in
                    XCTFail("Rendering must never install")
                    throw SliccyInstallError.invalidDownload
                }
            ),
            autoInstallEnabled: { false },
            openURL: { _ in
                XCTFail("Rendering must never open a browser")
                return false
            },
            isSliccstartDefaultBrowser: { false },
            makeDefaultBrowser: { _ in false }
        )
    }

    private func view(_ model: LauncherModel, supported: Bool = true) -> RootView {
        RootView(
            model: model,
            appUpdater: AppUpdater(owner: "ai-ecoverse", repo: "slicc", releasePrefix: "Sliccstart"),
            retirement: retirement(supported: supported),
            isBundledBuild: true
        )
    }

    private func target(_ name: String) -> AppTarget {
        // A drawn icon, not a bare NSImage(size:): SwiftUI renders an image
        // with no representations as nothing.
        let icon = NSImage(size: NSSize(width: 16, height: 16))
        icon.lockFocus()
        NSColor.systemBlue.setFill()
        NSRect(x: 0, y: 0, width: 16, height: 16).fill()
        icon.unlockFocus()
        return AppTarget(
            id: "/Applications/\(name).app",
            name: name,
            path: "/Applications/\(name).app",
            executablePath: "/Applications/\(name).app/Contents/MacOS/\(name)",
            type: .chromiumBrowser,
            icon: icon,
            debugSupport: .unknown,
            isDebugBuild: false,
            originalAppPath: nil,
            bundleId: "com.google.Chrome"
        )
    }

    func testTheWindowIsTheRetiredScreenOnAMacThatRunsSliccyAndTheBrowserScreenElsewhere() {
        ViewHosting.assertRendersDifferently(
            view(model(), supported: true),
            view(model(), supported: false),
            "a Mac that cannot run Sliccy is sent to the browser instead",
            width: 340,
            height: 520
        )
    }

    func testSessionsThatOutlivedTheUpdateAreListedUntilStopped() throws {
        let process = SliccProcess()
        let chrome = target("Chrome")
        let helper = Process()
        helper.executableURL = URL(fileURLWithPath: "/bin/sleep")
        helper.arguments = ["60"]
        try helper.run()
        addTeardownBlock { if helper.isRunning { helper.terminate() } }
        process._testing_seedLaunchRecord(
            id: chrome.id,
            process: helper,
            targetType: .chromiumBrowser,
            cdpPort: 39_323,
            servePort: 35_823,
            targetName: chrome.name
        )
        let none = model(targets: [chrome])
        let running = model(process: process, targets: [chrome])
        XCTAssertEqual(running.runningSessions.map(\.name), ["Chrome"])

        ViewHosting.assertRendersDifferently(view(none), view(running), width: 340, height: 520)
    }

    func testTheWindowReflectsTheUpdateStatus() {
        let idle = model()
        idle.isReady = true
        let failed = model()
        failed.isReady = true
        failed.updateCheckStatus = .failed("rate limited")

        ViewHosting.assertRendersDifferently(view(idle), view(failed), width: 340, height: 520)
    }
}

@MainActor
private final class InertConnector: WidgetTrayConnecting {
    weak var delegate: TrayFollowerConnectorDelegate?
    func start() async throws {}
    func stop() {}
}
