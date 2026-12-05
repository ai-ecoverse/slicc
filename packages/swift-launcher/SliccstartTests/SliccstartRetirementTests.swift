import AppKit
import XCTest

@testable import Sliccstart

/// The final Sliccstart: who gets Sliccy installed, what the kill switch
/// pauses, and that no entry point starts a new SLICC session.
@MainActor
final class SliccstartRetirementTests: XCTestCase {
    private var suite: String!
    private var defaults: UserDefaults!
    private let discovered = URL(fileURLWithPath: "/Applications/Sliccy.app")
    private let installed = URL(fileURLWithPath: "/Users/test/Applications/Sliccy.app")
    private var installedApps: [URL] = []
    private var appsExist = true
    private var valid = true
    private var installs = 0
    private var installResult: Result<URL, Error> = .failure(SliccyInstallError.invalidDownload)
    private var flagChecks = 0
    private var flag = true
    private var opened: [URL] = []
    private var launched: [URL] = []
    private var madeDefault: [URL] = []
    private var sliccstartIsDefault = false

    override func setUp() async throws {
        suite = "sliccstart.tests.retirement.\(UUID().uuidString)"
        defaults = UserDefaults(suiteName: suite)!
        installedApps = []
        appsExist = true
        valid = true
        installs = 0
        installResult = .success(installed)
        flagChecks = 0
        flag = true
        opened = []
        launched = []
        madeDefault = []
        sliccstartIsDefault = false
    }

    override func tearDown() async throws {
        defaults.removePersistentDomain(forName: suite)
    }

    private func offer(major: Int = 26, silicon: Bool = true) -> SliccyOffer {
        var route = SliccyAppRoute.Services()
        route.discover = { [self] in installedApps }
        route.exists = { [self] _ in appsExist }
        route.validate = { [self] url in
            guard valid else { throw SliccyRouteError.unsuitableApp }
            return SliccyApplication(url: url, version: SliccyRelease.version)
        }
        route.launch = { [self] url in
            launched.append(url)
            return true
        }
        route.isRunning = { _ in true }
        return SliccyOffer(
            defaults: defaults,
            osVersion: .init(majorVersion: major, minorVersion: 0, patchVersion: 0),
            isAppleSilicon: silicon,
            openURL: { _ in
                XCTFail("release notes are not part of the retired flow")
                return false
            },
            appRoute: SliccyAppRoute(services: route),
            install: { [self] progress in
                installs += 1
                await progress("Downloading Sliccy \(SliccyRelease.version)…")
                return try installResult.get()
            }
        )
    }

    private func retirement(major: Int = 26, silicon: Bool = true, opens: Bool = true) -> SliccstartRetirement {
        SliccstartRetirement(
            offer: offer(major: major, silicon: silicon),
            autoInstallEnabled: { [self] in
                flagChecks += 1
                return flag
            },
            openURL: { [self] url in
                opened.append(url)
                return opens
            },
            isSliccstartDefaultBrowser: { [self] in sliccstartIsDefault },
            makeDefaultBrowser: { [self] url in
                madeDefault.append(url)
                sliccstartIsDefault = false
                return true
            }
        )
    }

    // MARK: - Eligibility

    func testEligibilityIsTheSharedSliccyTest() {
        for major in [14, 15, 25, 26, 27] {
            for silicon in [false, true] {
                let expected = major >= SliccyRelease.minimumOSMajor && silicon
                let osVersion = OperatingSystemVersion(majorVersion: major, minorVersion: 0, patchVersion: 0)
                XCTAssertEqual(SliccyRelease.supports(osVersion: osVersion, isAppleSilicon: silicon), expected)
                let subject = retirement(major: major, silicon: silicon)
                XCTAssertEqual(subject.isSupported, expected, "macOS \(major), Apple silicon \(silicon)")
                XCTAssertEqual(subject.phase == .unsupported, !expected)
            }
        }
    }

    func testAnUnsupportedMacNeverInstallsAndOpensSliccInTheBrowser() async {
        for subject in [retirement(major: 25), retirement(silicon: false)] {
            await subject.begin()
            XCTAssertEqual(subject.phase, .unsupported)
            subject.openInBrowser()
        }
        XCTAssertEqual(installs, 0)
        XCTAssertEqual(flagChecks, 0, "an unsupported Mac has nothing to pause")
        XCTAssertEqual(opened, [RetiredSliccstart.browserURL, RetiredSliccstart.browserURL])
        XCTAssertEqual(RetiredSliccstart.browserURL.absoluteString, "https://www.sliccy.ai/7/")
    }

    // MARK: - Automatic installation and the kill switch

    func testASupportedMacInstallsSliccyAutomaticallyWhenTheFlagIsOn() async {
        let subject = retirement()
        XCTAssertEqual(subject.phase, .checking, "nothing is offered before the first check")

        await subject.begin()

        XCTAssertEqual(flagChecks, 1)
        XCTAssertEqual(installs, 1)
        XCTAssertEqual(subject.phase, .installed)
        XCTAssertEqual(subject.offer.installedURL, installed)
        XCTAssertTrue(launched.isEmpty, "installing must not open Sliccy by itself")
        XCTAssertTrue(opened.isEmpty)
    }

    func testTheKillSwitchPausesTheAutomaticInstallAndLeavesTheManualDownload() async {
        flag = false
        let subject = retirement()

        await subject.begin()

        XCTAssertEqual(installs, 0)
        XCTAssertEqual(subject.phase, .paused)
        subject.openManualDownload()
        XCTAssertEqual(opened, [RetiredSliccstart.manualDownloadURL])
        XCTAssertEqual(RetiredSliccstart.manualDownloadURL.absoluteString, "https://www.sliccy.ai/download/sliccy.dmg")
    }

    func testAPausedInstallResumesOnActivationOnceTheFlagIsBackOn() async {
        flag = false
        let subject = retirement()
        await subject.begin()
        await subject.refresh()
        XCTAssertEqual(subject.phase, .paused, "still off: still paused")
        XCTAssertEqual(installs, 0)

        flag = true
        await subject.refresh()

        XCTAssertEqual(installs, 1)
        XCTAssertEqual(subject.phase, .installed)
    }

    func testAnInstalledSliccyIsNotReinstalledAndTheFlagIsNotAsked() async {
        installedApps = [discovered]
        let subject = retirement()

        await subject.begin()

        XCTAssertEqual(subject.phase, .installed)
        XCTAssertEqual(subject.offer.installedURL, discovered)
        XCTAssertEqual(installs, 0)
        XCTAssertEqual(flagChecks, 0)
    }

    func testAnUnverifiableSliccyBlocksInstallationInsteadOfReplacingIt() async {
        installedApps = [discovered]
        valid = false
        let subject = retirement()

        await subject.begin()

        guard case .failed(let message) = subject.phase else {
            return XCTFail("expected a failure, got \(subject.phase)")
        }
        XCTAssertEqual(message, SliccyRouteError.unsuitableApp.localizedDescription)
        XCTAssertEqual(installs, 0)
        XCTAssertEqual(flagChecks, 0)
    }

    func testAFailedInstallCanBeRetried() async {
        installResult = .failure(SliccyInstallError.invalidDownload)
        let subject = retirement()

        await subject.begin()

        XCTAssertEqual(subject.phase, .failed(SliccyInstallError.invalidDownload.localizedDescription))
        subject.openManualDownload()
        XCTAssertEqual(opened, [RetiredSliccstart.manualDownloadURL], "the manual download is the fallback")

        installResult = .success(installed)
        await subject.retry()

        XCTAssertEqual(installs, 2)
        XCTAssertEqual(flagChecks, 2, "a retry asks the kill switch again")
        XCTAssertEqual(subject.phase, .installed)
    }

    func testAPauseAfterAFailedInstallShowsAsPausedNotAsTheOldFailure() async {
        installResult = .failure(SliccyInstallError.invalidDownload)
        let subject = retirement()
        await subject.begin()
        XCTAssertEqual(subject.phase, .failed(SliccyInstallError.invalidDownload.localizedDescription))

        flag = false
        await subject.retry()

        XCTAssertEqual(subject.phase, .paused, "the newer answer is the kill switch")
        XCTAssertEqual(installs, 1)
    }

    func testAnUnverifiableSliccyFoundAfterAPauseShowsAsAFailure() async {
        flag = false
        let subject = retirement()
        await subject.begin()
        XCTAssertEqual(subject.phase, .paused)

        installedApps = [discovered]
        valid = false
        await subject.refresh()

        XCTAssertEqual(subject.phase, .failed(SliccyRouteError.unsuitableApp.localizedDescription))
        XCTAssertFalse(subject.isPaused, "this run never read the flag")
    }

    func testARetryRespectsAKillSwitchTurnedOffMeanwhile() async {
        installResult = .failure(SliccyInstallError.invalidDownload)
        let subject = retirement()
        await subject.begin()
        flag = false
        installResult = .success(installed)

        await subject.retry()

        XCTAssertEqual(installs, 1)
        XCTAssertTrue(subject.isPaused)
        XCTAssertNil(subject.offer.installedURL)
    }

    func testSecondWindowDoesNotStartASecondInstallation() async {
        let subject = retirement()
        async let first: Void = subject.begin()
        async let second: Void = subject.begin()
        await first
        await second

        XCTAssertEqual(installs, 1)
        XCTAssertEqual(subject.phase, .installed)
    }

    func testARemovedSliccyOffersToInstallAgain() async {
        installedApps = [discovered]
        let subject = retirement()
        await subject.begin()
        XCTAssertEqual(subject.phase, .installed)
        installedApps = []
        appsExist = false

        await subject.refresh()

        XCTAssertNil(subject.offer.installedURL)
        XCTAssertEqual(subject.phase, .notInstalled)
        await subject.retry()
        XCTAssertEqual(installs, 1, "Install Sliccy runs the same steps as the automatic run")
    }

    func testOpenSliccyLaunchesTheInstalledApp() async {
        let subject = retirement()
        await subject.begin()

        await subject.offer.openInstalledApp()?.value

        XCTAssertEqual(launched, [installed])
        XCTAssertTrue(subject.offer.launchSucceeded, "the reveal-for-removal flow opens after this")
    }

    func testOpenSliccyHandsOffToSliccy() {
        let configuration = SliccyAppRoute.launchConfiguration()
        XCTAssertEqual(configuration.arguments, [SliccyAppRoute.handoffArgument])
        XCTAssertTrue(configuration.activates)
        XCTAssertFalse(configuration.allowsRunningApplicationSubstitution)
    }

    // MARK: - Default browser and links

    func testSliccyCanBeMadeTheDefaultBrowserWhileSliccstartHoldsTheRole() async {
        installedApps = [discovered]
        sliccstartIsDefault = true
        let subject = retirement()
        await subject.begin()
        XCTAssertTrue(subject.sliccstartIsDefaultBrowser)

        await subject.makeSliccyDefaultBrowser()

        XCTAssertEqual(madeDefault, [discovered])
        XCTAssertFalse(subject.sliccstartIsDefaultBrowser, "the role is re-read after macOS's confirmation")
    }

    func testMakingSliccyTheDefaultNeedsAnInstalledSliccy() async {
        flag = false
        sliccstartIsDefault = true
        let subject = retirement()
        await subject.begin()

        await subject.makeSliccyDefaultBrowser()

        XCTAssertTrue(madeDefault.isEmpty)
    }

    func testABrowserThatDoesNotOpenIsReported() {
        let subject = retirement(major: 25, opens: false)
        subject.openInBrowser()
        XCTAssertTrue(subject.linkOpenFailed)
    }

    // MARK: - No new sessions

    func testTheLiveBuildRefusesEveryEntryPoint() {
        XCTAssertEqual(NewSessionPolicy.live, .refusing)
        XCTAssertEqual(SliccProcess().sessionPolicy, .refusing)
        for entryPoint in SessionEntryPoint.allCases {
            XCTAssertFalse(NewSessionPolicy.live.admits(entryPoint), entryPoint.rawValue)
            XCTAssertTrue(NewSessionPolicy.accepting.admits(entryPoint), entryPoint.rawValue)
            XCTAssertThrowsError(try NewSessionPolicy.live.admit(entryPoint)) { error in
                XCTAssertEqual(error as? SliccstartRetiredError, SliccstartRetiredError(entryPoint: entryPoint))
                XCTAssertEqual(error.localizedDescription, RetiredSliccstart.refusalMessage)
            }
        }
    }

    func testTheProcessRefusesEveryLaunchBeforeTouchingAPortOrSpawning() async {
        let spawn = SliccProcess.SpawnServices(
            resolveLaunchConfiguration: { _, _ in
                XCTFail("a refused launch must not resolve a binary")
                throw SliccProcess.LaunchError.serverBinaryNotFound
            },
            runProcess: { _ in XCTFail("a refused launch must not spawn") },
            isPortInUse: { _ in
                XCTFail("a refused launch must not probe ports")
                return false
            }
        )
        let terminal = TerminalFollowerLaunchService(
            findCliBinary: { "/usr/local/bin/slicc" },
            downloadCli: { _ in
                XCTFail("a refused terminal follower must not download the CLI")
                return URL(fileURLWithPath: "/unused")
            },
            resolveLoginShell: { "/bin/zsh" },
            loadTemplate: { FollowCommandTemplate.defaultTemplate },
            launchTerminal: { _, _ in XCTFail("a refused terminal follower must not open a terminal") }
        )
        let process = SliccProcess(terminalFollowerLaunchService: terminal, spawnServices: spawn)
        process.leaderJoinUrl = "https://tray.test/join/x.secret"

        XCTAssertThrowsError(try process.launchStandalone(target("Chrome"))) {
            XCTAssertEqual($0 as? SliccstartRetiredError, SliccstartRetiredError(entryPoint: .standalone))
        }
        XCTAssertThrowsError(try process.launchBrowserFollower(target("Chrome"), joinUrl: "https://tray.test/join/x.secret")) {
            XCTAssertEqual($0 as? SliccstartRetiredError, SliccstartRetiredError(entryPoint: .browserFollower))
        }
        XCTAssertThrowsError(try process.launchWithElectronApp(target("Signal", type: .electronApp))) {
            XCTAssertEqual($0 as? SliccstartRetiredError, SliccstartRetiredError(entryPoint: .electron))
        }
        do {
            try await process.launchTerminalFollower(
                target("Terminal", type: .terminal), joinURLOverride: "https://tray.test/join/x.secret")
            XCTFail("the terminal follower must be refused")
        } catch {
            XCTAssertEqual(error as? SliccstartRetiredError, SliccstartRetiredError(entryPoint: .terminalFollower))
        }
        XCTAssertTrue(process.runningSessionIDs.isEmpty)
    }

    private func target(_ name: String, type: AppTargetType = .chromiumBrowser) -> AppTarget {
        AppTarget(
            id: "/Applications/\(name).app",
            name: name,
            path: "/Applications/\(name).app",
            executablePath: "/Applications/\(name).app/Contents/MacOS/\(name)",
            type: type,
            icon: NSImage(),
            debugSupport: .supported,
            isDebugBuild: false,
            originalAppPath: nil,
            bundleId: "com.test.\(name.lowercased())"
        )
    }
}
