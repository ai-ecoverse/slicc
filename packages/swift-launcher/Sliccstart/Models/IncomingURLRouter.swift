import AppKit
import Foundation
import os

private let log = Logger(subsystem: "com.slicc.sliccstart", category: "IncomingURL")

enum IncomingURLRouterError: LocalizedError, Equatable {
    case noBrowser

    var errorDescription: String? {
        switch self {
        case .noBrowser:
            return "Sliccy could not open the link, and no other web browser is installed to open it instead."
        }
    }
}

/// Opens the links macOS hands to Sliccstart while it is still the default
/// web browser.
///
/// Sliccstart is retired and starts no SLICC browser of its own any more, so
/// every link goes to Sliccy, its successor — and, the first time in a run,
/// macOS is asked to make Sliccy the default browser instead. Only where
/// Sliccy is not installed or cannot run (an unsupported Mac, an unverifiable
/// copy, a failed launch) does the link fall back to Google Chrome, or to
/// another installed browser when Chrome is missing.
@MainActor
final class IncomingURLRouter {
    /// Where a batch of links went. Returned so routing is assertable.
    enum Destination: Equatable {
        case sliccy(URL)
        case fallbackBrowser(URL)
        case dropped
    }

    /// Everything that touches LaunchServices, so the routing is testable
    /// without opening an app or rewriting the user's default browser.
    struct Services {
        /// The verified installed Sliccy this Mac can run, or nil.
        var runnableSliccy: @MainActor () async -> URL?
        /// Google Chrome, else another installed web browser that is neither
        /// Sliccstart nor Sliccy.
        var fallbackBrowser: @MainActor () -> URL?
        /// Hands the links to that app (`isSliccy` picks the configuration,
        /// see ``IncomingURLRouter/openConfiguration(isSliccy:)``); throws when
        /// it cannot be opened.
        var open: @MainActor (_ urls: [URL], _ app: URL, _ isSliccy: Bool) async throws -> Void
        var sliccstartIsDefaultBrowser: @MainActor () -> Bool
        /// Raises macOS's own "change your default web browser" confirmation.
        var offerDefaultBrowser: @MainActor (URL) async -> Void
        var report: (Error) -> Void = { LauncherErrorReport.report(.openIncomingUrl, $0) }

        @MainActor static func live(offer: SliccyOffer) -> Services {
            Services(
                runnableSliccy: {
                    guard offer.isSupported else { return nil }
                    if offer.installedURL == nil { await offer.refreshInstalledApp() }
                    return offer.installedURL
                },
                fallbackBrowser: {
                    let workspace = NSWorkspace.shared
                    return IncomingURLRouter.fallbackBrowser(
                        chrome: workspace.urlForApplication(withBundleIdentifier: IncomingURLRouter.chromeBundleIdentifier),
                        handlers: workspace.urlsForApplications(toOpen: DefaultBrowserRegistration.probeURL),
                        bundleIdentifier: { Bundle(url: $0)?.bundleIdentifier }
                    )
                },
                open: { urls, app, isSliccy in
                    _ = try await NSWorkspace.shared.open(
                        urls, withApplicationAt: app, configuration: IncomingURLRouter.openConfiguration(isSliccy: isSliccy))
                },
                sliccstartIsDefaultBrowser: { DefaultBrowserRegistration.isDefault() },
                offerDefaultBrowser: { _ = await DefaultBrowserRegistration.makeDefault(bundleURL: $0) }
            )
        }
    }

    /// Schemes we accept. `http`/`https` are the default-browser role;
    /// `file` covers the HTML documents `CFBundleDocumentTypes` claims.
    /// Everything else (`javascript:`, `data:`, custom app schemes) is
    /// dropped rather than forwarded.
    static let openableSchemes: Set<String> = ["http", "https", "file"]
    static let chromeBundleIdentifier = "com.google.Chrome"
    /// Never a fallback: Sliccstart would hand the link back to itself, and
    /// Sliccy has already been tried.
    static let excludedFallbackIdentifiers: Set<String> = ["com.slicc.sliccstart", "ai.sliccy.mac"]

    private let services: Services
    private var hasOfferedSliccyAsDefault = false

    init(services: Services) {
        self.services = services
    }

    /// Sliccy gets what **Open Sliccy** gives it: the handoff argument (a link
    /// is often what starts Sliccy first; Sliccy never makes a second session
    /// from a repeated one) and no substitution, so the links reach the
    /// verified copy rather than another running Sliccy with the same bundle
    /// id. A fallback browser is only asked to come forward.
    static func openConfiguration(isSliccy: Bool) -> NSWorkspace.OpenConfiguration {
        guard isSliccy else {
            let configuration = NSWorkspace.OpenConfiguration()
            configuration.activates = true
            return configuration
        }
        return SliccyAppRoute.launchConfiguration()
    }

    static func openableURLs(from urls: [URL]) -> [URL] {
        urls.filter { openableSchemes.contains($0.scheme?.lowercased() ?? "") }
    }

    /// Chrome when it is installed, else the first other registered web
    /// browser that is neither Sliccstart nor Sliccy.
    static func fallbackBrowser(
        chrome: URL?,
        handlers: [URL],
        bundleIdentifier: (URL) -> String?
    ) -> URL? {
        if let chrome { return chrome }
        return handlers.first { handler in
            guard let identifier = bundleIdentifier(handler) else { return false }
            return !excludedFallbackIdentifiers.contains(identifier)
        }
    }

    /// One `application(_:open:)` delivery. Each is routed on its own: with
    /// no leader to wait for, there is nothing to queue behind.
    @discardableResult
    func handle(_ urls: [URL]) async -> Destination {
        let links = Self.openableURLs(from: urls)
        guard !links.isEmpty else { return .dropped }

        if let sliccy = await services.runnableSliccy() {
            do {
                try await services.open(links, sliccy, true)
                log.info("handle: opened \(links.count, privacy: .public) link(s) in Sliccy")
                await offerSliccyAsDefaultIfNeeded(sliccy)
                return .sliccy(sliccy)
            } catch {
                // Sliccy is installed but cannot run right now: the link must
                // still open somewhere.
                log.error("handle: Sliccy could not open the link: \(error.localizedDescription, privacy: .public)")
                services.report(error)
            }
        }

        guard let browser = services.fallbackBrowser() else {
            log.error("handle: no browser to open \(links.count, privacy: .public) link(s)")
            services.report(IncomingURLRouterError.noBrowser)
            return .dropped
        }
        do {
            try await services.open(links, browser, false)
            log.info("handle: opened \(links.count, privacy: .public) link(s) in the fallback browser")
            return .fallbackBrowser(browser)
        } catch {
            log.error("handle: the fallback browser failed: \(error.localizedDescription, privacy: .public)")
            services.report(error)
            return .dropped
        }
    }

    /// Once per run, and only while Sliccstart still holds the role: a user
    /// who keeps Sliccstart is not asked again on every click.
    private func offerSliccyAsDefaultIfNeeded(_ sliccy: URL) async {
        guard !hasOfferedSliccyAsDefault, services.sliccstartIsDefaultBrowser() else { return }
        hasOfferedSliccyAsDefault = true
        await services.offerDefaultBrowser(sliccy)
    }
}
