import XCTest

@testable import Sliccstart

/// Routing of links macOS hands to Sliccstart while it still holds the default
/// web browser role: to Sliccy, and to Chrome only where Sliccy isn't
/// installed or can't run.
@MainActor
final class IncomingURLRouterTests: XCTestCase {
    private let sliccy = URL(fileURLWithPath: "/Applications/Sliccy.app")
    private let chrome = URL(fileURLWithPath: "/Applications/Google Chrome.app")
    private let links = [URL(string: "https://example.com/a")!, URL(string: "https://example.com/b")!]

    private var runnableSliccy: URL?
    private var fallback: URL?
    private var sliccyFails = false
    private var fallbackFails = false
    private var sliccstartIsDefault = false
    private var opened: [(urls: [URL], app: URL, isSliccy: Bool)] = []
    private var offeredDefault: [URL] = []
    private var reported: [Error] = []

    override func setUp() async throws {
        runnableSliccy = sliccy
        fallback = chrome
        sliccyFails = false
        fallbackFails = false
        sliccstartIsDefault = false
        opened = []
        offeredDefault = []
        reported = []
    }

    private func router() -> IncomingURLRouter {
        IncomingURLRouter(
            services: IncomingURLRouter.Services(
                runnableSliccy: { [self] in runnableSliccy },
                fallbackBrowser: { [self] in fallback },
                open: { [self] urls, app, isSliccy in
                    if app == sliccy, sliccyFails { throw CocoaError(.fileReadNoPermission) }
                    if app == chrome, fallbackFails { throw CocoaError(.fileNoSuchFile) }
                    opened.append((urls, app, isSliccy))
                },
                sliccstartIsDefaultBrowser: { [self] in sliccstartIsDefault },
                offerDefaultBrowser: { [self] in offeredDefault.append($0) },
                report: { [self] in reported.append($0) }
            )
        )
    }

    func testOpenableURLsKeepsWebAndFileLinksOnly() {
        let urls = IncomingURLRouter.openableURLs(from: [
            URL(string: "https://example.com")!,
            URL(string: "http://example.org")!,
            URL(string: "file:///Users/x/page.html")!,
            URL(string: "javascript:alert(1)")!,
            URL(string: "data:text/html,<b>x</b>")!,
            URL(string: "slack://channel?id=1")!,
        ])

        XCTAssertEqual(
            urls.map(\.absoluteString),
            ["https://example.com", "http://example.org", "file:///Users/x/page.html"]
        )
    }

    func testLinksGoToSliccyWhenItIsInstalledAndRuns() async {
        let destination = await router().handle(links + [URL(string: "javascript:alert(1)")!])

        XCTAssertEqual(destination, .sliccy(sliccy))
        XCTAssertEqual(opened.count, 1)
        XCTAssertEqual(opened.first?.app, sliccy)
        XCTAssertEqual(opened.first?.urls, links, "unsafe schemes never reach Sliccy")
        XCTAssertEqual(opened.first?.isSliccy, true)
        XCTAssertTrue(reported.isEmpty)
    }

    func testSliccyIsOpenedLikeOpenSliccyAndTheFallbackOnlyComesForward() {
        // A link is often what starts Sliccy first, so it carries the handoff
        // argument, and no other running Sliccy may take the links.
        let sliccy = IncomingURLRouter.openConfiguration(isSliccy: true)
        XCTAssertEqual(sliccy.arguments, [SliccyAppRoute.handoffArgument])
        XCTAssertFalse(sliccy.allowsRunningApplicationSubstitution)
        XCTAssertTrue(sliccy.activates)

        let browser = IncomingURLRouter.openConfiguration(isSliccy: false)
        XCTAssertEqual(browser.arguments, [])
        XCTAssertTrue(browser.activates)
    }

    func testLinksFallBackToChromeWhereSliccyIsNotInstalledOrCannotRun() async {
        // Not installed, or an Intel / pre-macOS 26 Mac: the live service
        // returns no runnable Sliccy for both.
        runnableSliccy = nil

        let destination = await router().handle(links)

        XCTAssertEqual(destination, .fallbackBrowser(chrome))
        XCTAssertEqual(opened.map { $0.app }, [chrome])
        XCTAssertEqual(opened.first?.isSliccy, false)
        XCTAssertTrue(offeredDefault.isEmpty, "Sliccy is not offered as the default where it cannot run")
    }

    func testASliccyThatFailsToOpenTheLinkFallsBackToChromeAndIsReported() async {
        sliccyFails = true

        let destination = await router().handle(links)

        XCTAssertEqual(destination, .fallbackBrowser(chrome))
        XCTAssertEqual(opened.map { $0.app }, [chrome], "the clicked link must still open")
        XCTAssertEqual(reported.count, 1)
    }

    func testWithNoBrowserAtAllTheLinkIsReportedNotSwallowed() async {
        runnableSliccy = nil
        fallback = nil

        let destination = await router().handle(links)

        XCTAssertEqual(destination, .dropped)
        XCTAssertEqual(reported.map { $0 as? IncomingURLRouterError }, [.noBrowser])
    }

    func testAFallbackBrowserThatFailsIsReported() async {
        runnableSliccy = nil
        fallbackFails = true

        let destination = await router().handle(links)

        XCTAssertEqual(destination, .dropped)
        XCTAssertEqual(reported.count, 1)
    }

    func testNothingOpenableIsDroppedQuietly() async {
        let destination = await router().handle([URL(string: "javascript:alert(1)")!])

        XCTAssertEqual(destination, .dropped)
        XCTAssertTrue(opened.isEmpty)
        XCTAssertTrue(reported.isEmpty)
    }

    func testSliccyIsOfferedAsTheDefaultBrowserOncePerRun() async {
        sliccstartIsDefault = true
        let subject = router()

        await subject.handle(links)
        await subject.handle(links)

        XCTAssertEqual(offeredDefault, [sliccy], "a user who keeps Sliccstart is not asked on every click")
        XCTAssertEqual(opened.count, 2)
    }

    func testSliccyIsNotOfferedWhenSliccstartNoLongerHoldsTheRole() async {
        sliccstartIsDefault = false

        await router().handle(links)

        XCTAssertTrue(offeredDefault.isEmpty)
    }

    func testTheFallbackIsChromeThenAnyOtherBrowserButNeverSliccstartOrSliccy() {
        let sliccstart = URL(fileURLWithPath: "/Applications/Sliccstart.app")
        let safari = URL(fileURLWithPath: "/Applications/Safari.app")
        let identifiers: [URL: String] = [
            sliccstart: "com.slicc.sliccstart",
            sliccy: "ai.sliccy.mac",
            safari: "com.apple.Safari",
        ]
        let identify = { (url: URL) in identifiers[url] }

        XCTAssertEqual(
            IncomingURLRouter.fallbackBrowser(chrome: chrome, handlers: [safari], bundleIdentifier: identify),
            chrome
        )
        XCTAssertEqual(
            IncomingURLRouter.fallbackBrowser(chrome: nil, handlers: [sliccstart, sliccy, safari], bundleIdentifier: identify),
            safari
        )
        XCTAssertNil(IncomingURLRouter.fallbackBrowser(chrome: nil, handlers: [sliccstart, sliccy], bundleIdentifier: identify))
        XCTAssertEqual(IncomingURLRouter.chromeBundleIdentifier, "com.google.Chrome")
    }

    func testTheLiveSliccyLookupIsEmptyOnAnUnsupportedMac() async {
        var route = SliccyAppRoute.Services()
        route.discover = {
            XCTFail("an unsupported Mac must not look for Sliccy")
            return []
        }
        let offer = SliccyOffer(
            defaults: UserDefaults(suiteName: "sliccstart.tests.router.\(UUID().uuidString)")!,
            osVersion: .init(majorVersion: 15, minorVersion: 0, patchVersion: 0),
            isAppleSilicon: true,
            appRoute: SliccyAppRoute(services: route)
        )

        let found = await IncomingURLRouter.Services.live(offer: offer).runnableSliccy()

        XCTAssertNil(found)
    }

    func testTheLiveSliccyLookupUsesTheVerifiedInstalledApp() async {
        let app = sliccy
        var route = SliccyAppRoute.Services()
        route.discover = { return [app] }
        route.exists = { _ in true }
        route.validate = { SliccyApplication(url: $0, version: SliccyRelease.version) }
        let offer = SliccyOffer(
            defaults: UserDefaults(suiteName: "sliccstart.tests.router.\(UUID().uuidString)")!,
            osVersion: .init(majorVersion: 26, minorVersion: 0, patchVersion: 0),
            isAppleSilicon: true,
            appRoute: SliccyAppRoute(services: route)
        )

        let found = await IncomingURLRouter.Services.live(offer: offer).runnableSliccy()

        XCTAssertEqual(found, sliccy)
    }
}
