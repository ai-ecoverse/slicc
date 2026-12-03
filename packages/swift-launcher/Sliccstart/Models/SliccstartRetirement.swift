import AppKit
import Foundation
import Observation
import os

private let log = Logger(subsystem: "com.slicc.sliccstart", category: "Retirement")

/// Every place a new SLICC session could start from in Sliccstart.
enum SessionEntryPoint: String, CaseIterable, Sendable {
    case standalone = "standalone browser"
    case browserFollower = "browser follower"
    case electron = "Electron app"
    case autoLaunch = "auto-launch"
    case terminalFollower = "terminal follower"
    case computerFollow = "computer follow"
    case updateRuntime = "runtime update"
}

/// Whether this build starts new SLICC sessions.
///
/// The final Sliccstart never does (`live`): SLICC 6 is archived, and Sliccy
/// or SLICC 7 in the browser takes over. Sessions the previous Sliccstart
/// left running and this one reattached after the update are not new, so
/// they keep running until they are stopped. `accepting` exists for tests of
/// the launch paths, which are still compiled and still reattach.
enum NewSessionPolicy: Equatable, Sendable {
    case accepting
    case refusing

    static let live: NewSessionPolicy = .refusing

    func admits(_ entryPoint: SessionEntryPoint) -> Bool {
        switch self {
        case .accepting: true
        case .refusing: false
        }
    }

    func admit(_ entryPoint: SessionEntryPoint) throws {
        guard admits(entryPoint) else { throw SliccstartRetiredError(entryPoint: entryPoint) }
    }
}

/// Thrown by every refused entry point. Not a fault, so never reported.
struct SliccstartRetiredError: LocalizedError, Equatable {
    let entryPoint: SessionEntryPoint
    var errorDescription: String? { RetiredSliccstart.refusalMessage }
}

/// Where the retired Sliccstart sends people, and what it says when it
/// refuses. A plain namespace, so nonisolated code can read it too.
enum RetiredSliccstart {
    static let browserURL = URL(string: "https://www.sliccy.ai/7/")!
    /// Redirects to the newest Sliccy DMG on GitHub.
    static let manualDownloadURL = URL(string: "https://www.sliccy.ai/download/sliccy.dmg")!
    static let refusalMessage =
        "Sliccstart is retired and no longer starts SLICC sessions. Continue in Sliccy, or use SLICC in your browser at www.sliccy.ai/7/."
}

/// The final Sliccstart's window: where SLICC continues on this Mac.
///
/// On a Mac that can run Sliccy (`SliccyRelease.supports`), the pinned,
/// verified Sliccy release is installed automatically in the background with
/// ``SliccyInstaller`` — unless the central `sliccstart-auto-install-sliccy`
/// flag says "off" — and the window then offers **Open Sliccy** and the
/// reveal-for-removal flow of ``SliccyOffer``. Every other Mac is sent to
/// SLICC 7 in the browser.
@MainActor
@Observable
final class SliccstartRetirement {
    /// What the window shows. Derived, so it can never disagree with the
    /// offer's own install and discovery state.
    enum Phase: Equatable {
        /// Intel, or older than macOS 26: SLICC continues in the browser.
        case unsupported
        /// Looking for an installed Sliccy, or asking the worker's flag.
        case checking
        case installing(String)
        /// The central kill switch paused the automatic installation.
        case paused
        case failed(String)
        /// Nothing installed and nothing running, e.g. after a cancelled or
        /// removed installation.
        case notInstalled
        case installed
    }

    let offer: SliccyOffer
    private(set) var hasStarted = false
    private(set) var isRunning = false
    private(set) var isPaused = false
    private(set) var linkOpenFailed = false
    private(set) var sliccstartIsDefaultBrowser = false
    private(set) var isMakingSliccyDefault = false
    @ObservationIgnored private let autoInstallEnabled: () async -> Bool
    @ObservationIgnored private let openURL: (URL) -> Bool
    @ObservationIgnored private let isSliccstartDefaultBrowser: () -> Bool
    @ObservationIgnored private let makeDefaultBrowser: (URL) async -> Bool

    init(
        offer: SliccyOffer,
        autoInstallEnabled: @escaping () async -> Bool = {
            await RemoteFeatureFlags().isEnabled(RemoteFeatureFlags.autoInstallSliccy)
        },
        openURL: @escaping (URL) -> Bool = { NSWorkspace.shared.open($0) },
        isSliccstartDefaultBrowser: @escaping () -> Bool = { DefaultBrowserRegistration.isDefault() },
        makeDefaultBrowser: @escaping (URL) async -> Bool = { await DefaultBrowserRegistration.makeDefault(bundleURL: $0) }
    ) {
        self.offer = offer
        self.autoInstallEnabled = autoInstallEnabled
        self.openURL = openURL
        self.isSliccstartDefaultBrowser = isSliccstartDefaultBrowser
        self.makeDefaultBrowser = makeDefaultBrowser
    }

    var isSupported: Bool { offer.isSupported }

    var phase: Phase {
        guard offer.isSupported else { return .unsupported }
        if offer.installedURL != nil { return .installed }
        if let status = offer.installStatus { return .installing(status) }
        if !hasStarted || isRunning || offer.isCheckingInstalled { return .checking }
        // An unverifiable Sliccy blocks installing whatever the flag says. A
        // pause read after a failed install is the newer answer, so it
        // outranks that install's error.
        if let error = offer.discoveryError { return .failed(error) }
        if isPaused { return .paused }
        if let error = offer.installError { return .failed(error) }
        return .notInstalled
    }

    /// The window's first `.task`. Later windows only refresh.
    func begin() async {
        guard !hasStarted else { return await refresh() }
        hasStarted = true
        await run()
    }

    /// **Try Again** / **Install Sliccy**: the same steps as the automatic
    /// run, including the kill switch, which may have changed meanwhile.
    func retry() async {
        hasStarted = true
        await run()
    }

    /// App activation: notice an app installed or removed meanwhile, the
    /// default-browser role, and a kill switch that was turned back on.
    func refresh() async {
        refreshDefaultBrowser()
        guard offer.isSupported, !isRunning else { return }
        if hasStarted, isPaused, offer.installedURL == nil {
            await run()
        } else {
            await offer.refreshInstalledApp()
        }
    }

    /// Discover, then ask the flag, then install. An installed or unsuitable
    /// Sliccy stops the run before the flag is read: neither installs.
    private func run() async {
        guard offer.isSupported, !isRunning, !offer.isInstalling else { return }
        isRunning = true
        defer { isRunning = false }
        // Only this run's flag reading may say "paused".
        isPaused = false
        refreshDefaultBrowser()
        await offer.refreshInstalledApp()
        guard offer.installedURL == nil, offer.discoveryError == nil else { return }
        let enabled = await autoInstallEnabled()
        isPaused = !enabled
        guard enabled else {
            log.info("automatic Sliccy installation paused by the central flag")
            return
        }
        log.info("installing Sliccy \(SliccyRelease.version, privacy: .public) automatically")
        await offer.startInstallation()?.value
        refreshDefaultBrowser()
    }

    /// *Use SLICC in your browser*: the default browser, which hands the link
    /// on (through ``IncomingURLRouter``) when Sliccstart still holds that role.
    func openInBrowser() {
        linkOpenFailed = !openURL(RetiredSliccstart.browserURL)
    }

    /// The fallback when installation fails or is paused.
    func openManualDownload() {
        linkOpenFailed = !openURL(RetiredSliccstart.manualDownloadURL)
    }

    /// Raises macOS's own "change your default web browser" confirmation.
    func makeSliccyDefaultBrowser() async {
        guard let sliccy = offer.installedURL, !isMakingSliccyDefault else { return }
        isMakingSliccyDefault = true
        defer { isMakingSliccyDefault = false }
        _ = await makeDefaultBrowser(sliccy)
        refreshDefaultBrowser()
    }

    private func refreshDefaultBrowser() {
        sliccstartIsDefaultBrowser = isSliccstartDefaultBrowser()
    }
}
