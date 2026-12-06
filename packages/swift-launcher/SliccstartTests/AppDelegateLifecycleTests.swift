import AppKit
import AppUpdater
import SliccTraySession
import XCTest

@testable import Sliccstart

/// What quitting does to the user's running browsers.
///
/// The two paths are not interchangeable: a normal quit stops every runtime
/// and withdraws this device's advertised session, while a quit that is really
/// an update **must** leave the browsers running, keep the session advertised,
/// and persist enough to reattach — otherwise "Restart to Update" silently
/// closes everything the user had open.
@MainActor
final class AppDelegateLifecycleTests: XCTestCase {
    private var suiteName: String!
    private var defaults: UserDefaults!

    override func setUp() {
        super.setUp()
        suiteName = "sliccstart.tests.delegate.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suiteName)
    }

    override func tearDown() {
        UserDefaults.standard.removePersistentDomain(forName: suiteName)
        super.tearDown()
    }

    private func makeDelegate(
        process: LifecycleProcess = LifecycleProcess()
    ) -> (SliccstartAppDelegate, LifecycleProcess, TraySessionSyncStore) {
        let store = TraySessionSyncStore(
            backend: InMemoryKeyValueBackend(),
            deviceId: "this-device",
            deviceName: "This Mac"
        )
        let delegate = SliccstartAppDelegate(
            sliccProcess: process,
            sessionStore: store,
            fileProviderCoordinator: FileProviderCoordinator(defaults: defaults),
            appUpdater: AppUpdater(owner: "ai-ecoverse", repo: "slicc", releasePrefix: "Sliccstart")
        )
        return (delegate, process, store)
    }

    private var terminationNotice: Notification {
        Notification(name: NSApplication.willTerminateNotification)
    }

    func testAPlainQuitStopsEveryRuntimeAndUnadvertisesTheSession() {
        let (delegate, process, store) = makeDelegate()
        store.publish(joinUrl: "https://tray.test/join/x.secret", label: "Chrome")
        XCTAssertEqual(store.localSessions.count, 1)

        delegate.applicationWillTerminate(terminationNotice)

        XCTAssertEqual(process.stopAllCalls, 1)
        XCTAssertEqual(process.detachCalls, 0)
        XCTAssertTrue(
            store.localSessions.isEmpty,
            "another device must not be offered a session whose leader just died"
        )
    }

    func testQuittingForAnUpdateDetachesAndKeepsTheSessionAdvertised() {
        let (delegate, process, store) = makeDelegate()
        store.publish(joinUrl: "https://tray.test/join/x.secret", label: "Chrome")
        process.isPreparingForUpdate = true

        delegate.applicationWillTerminate(terminationNotice)

        XCTAssertEqual(process.detachCalls, 1)
        XCTAssertEqual(
            process.stopAllCalls,
            0,
            "the whole point of the update path is that the browsers keep running"
        )
        XCTAssertEqual(
            store.localSessions.count,
            1,
            "the tray stays live across the relaunch, so it stays advertised"
        )
    }

    /// `@NSApplicationDelegateAdaptor` constructs the delegate through the
    /// Objective-C runtime, not through Swift's overload resolution — so a
    /// designated initializer with all-defaulted parameters is not enough, and
    /// the app traps on launch. Swift's `SliccstartAppDelegate()` resolves
    /// statically and would NOT catch it; going through `NSObject.Type` does.
    func testTheDelegateIsConstructibleFromTheObjCRuntime() {
        let type: NSObject.Type = SliccstartAppDelegate.self
        let instance = type.init()
        XCTAssertTrue(
            instance is SliccstartAppDelegate,
            "the app delegate must answer -init, or SwiftUI cannot build it"
        )
    }

    func testTheDelegateBuildsTheWindowModelOverItsOwnCollaborators() {
        let (delegate, process, store) = makeDelegate()
        XCTAssertTrue(delegate.model.process === process)
        XCTAssertTrue(delegate.model.sessionStore === store)
        XCTAssertTrue(delegate.model.fileProviderCoordinator === delegate.fileProviderCoordinator)
    }

    func testIncomingLinksGoToSliccyAndNeverStartASession() async {
        let (delegate, process, _) = makeDelegate()
        let opened = OpenedLinks()
        let sliccy = URL(fileURLWithPath: "/Applications/Sliccy.app")
        delegate.urlRouterServices = IncomingURLRouter.Services(
            runnableSliccy: { sliccy },
            fallbackBrowser: { nil },
            open: { urls, app, _ in opened.record(urls, in: app) },
            sliccstartIsDefaultBrowser: { false },
            offerDefaultBrowser: { _ in XCTFail("Sliccstart is not the default here") },
            report: { XCTFail("unexpected report: \($0)") }
        )

        delegate.application(
            NSApplication.shared,
            open: [URL(string: "https://example.test/one")!, URL(string: "https://example.test/two")!]
        )
        // The router is built and driven on a hop to the main actor.
        for _ in 0..<8 { await Task.yield() }

        XCTAssertEqual(opened.apps, [sliccy])
        XCTAssertEqual(opened.linkCount, 2)
        XCTAssertNotNil(delegate.urlRouter, "kept, so the default-browser offer is made once per run")
        XCTAssertTrue(process.standaloneLaunches.isEmpty, "a link must never start a SLICC browser")
    }

    func testTheDelegateBuildsARetiredLauncher() {
        let delegate = SliccstartAppDelegate()
        XCTAssertEqual(delegate.sliccProcess.sessionPolicy, .refusing)
        XCTAssertEqual(delegate.model.sessionPolicy, .refusing)
        XCTAssertTrue(delegate.retirement.offer === delegate.sliccyOffer)
    }
}

/// What the stubbed LaunchServices was asked to open.
@MainActor
private final class OpenedLinks {
    private(set) var apps: [URL] = []
    private(set) var linkCount = 0

    func record(_ urls: [URL], in app: URL) {
        apps.append(app)
        linkCount += urls.count
    }
}

/// Counts the lifecycle calls instead of signalling real child processes.
private final class LifecycleProcess: SliccProcess {
    var stopAllCalls = 0
    var detachCalls = 0
    var openedUrls: [String] = []
    var standaloneLaunches: [String] = []
    var isLeaderReadyCalls = 0

    override func stopAll() {
        stopAllCalls += 1
    }

    @discardableResult
    override func detachAll() -> [PersistedLaunchRecord] {
        detachCalls += 1
        return []
    }

    override func launchStandalone(_ target: AppTarget) throws {
        standaloneLaunches.append(target.name)
    }

    override func isLeaderReady() -> Bool {
        isLeaderReadyCalls += 1
        return false
    }
}
