import Foundation
import XCTest

@testable import Sliccstart

/// The kill switch read from `/api/flags`: a clear "off" pauses, and every
/// unclear answer falls back to the bundled default instead of blocking.
final class RemoteFeatureFlagsTests: XCTestCase {
    private let id = RemoteFeatureFlags.autoInstallSliccy

    private func body(_ flags: [String: String]) -> Data {
        // The worker's response shape (`packages/cloudflare-worker/src/flags.ts`).
        (try? JSONSerialization.data(withJSONObject: ["float": "default", "flags": flags])) ?? Data()
    }

    func testTheFlagIdIsTheOneTheWorkerServes() {
        XCTAssertEqual(id, "sliccstart-auto-install-sliccy")
    }

    func testOnAndOffAreReadFromTheWorker() {
        for value in ["on", "1", "true"] {
            XCTAssertTrue(RemoteFeatureFlags.resolve(id, status: 200, body: body([id: value]), fallback: false), value)
        }
        for value in ["off", "0", "false", "OFF", ""] {
            XCTAssertFalse(RemoteFeatureFlags.resolve(id, status: 200, body: body([id: value]), fallback: true), value)
        }
    }

    func testAnUnclearAnswerFallsBackToTheBundledDefault() {
        let fallbacks: [(Int, Data)] = [
            (200, body(["experimental-settings": "on"])),  // key missing
            (200, Data("not json".utf8)),
            (200, Data(#"{"flags":{"sliccstart-auto-install-sliccy":false}}"#.utf8)),  // not a string
            (404, body([id: "off"])),
            (500, Data()),
        ]
        for (status, data) in fallbacks {
            XCTAssertTrue(RemoteFeatureFlags.resolve(id, status: status, body: data, fallback: true))
            XCTAssertFalse(RemoteFeatureFlags.resolve(id, status: status, body: data, fallback: false))
        }
    }

    func testANetworkFailureDefaultsToOn() async {
        let flags = RemoteFeatureFlags(endpoint: URL(string: "https://flags.test/api/flags")!) { _ in
            throw URLError(.notConnectedToInternet)
        }
        let enabled = await flags.isEnabled(id)
        XCTAssertTrue(enabled)
    }

    func testTheRequestAsksTheEndpointWithoutACachedAnswer() async {
        let seen = RequestBox()
        let off = body([id: "off"])
        let flags = RemoteFeatureFlags(endpoint: URL(string: "https://flags.test/api/flags")!) { request in
            seen.set(request)
            return (200, off)
        }

        let enabled = await flags.isEnabled(id)

        XCTAssertFalse(enabled)
        XCTAssertEqual(seen.request?.url?.absoluteString, "https://flags.test/api/flags")
        XCTAssertEqual(seen.request?.httpMethod, "GET")
        XCTAssertEqual(seen.request?.cachePolicy, .reloadIgnoringLocalCacheData)
        XCTAssertEqual(seen.request?.timeoutInterval, RemoteFeatureFlags.timeout)
    }

    func testTheEndpointIsProductionUnlessAWorkerOverrideIsSet() {
        XCTAssertEqual(RemoteFeatureFlags.endpoint(environment: [:]).absoluteString, "https://www.sliccy.ai/api/flags")
        XCTAssertEqual(
            RemoteFeatureFlags.endpoint(environment: ["WORKER_BASE_URL": "https://slicc-tray-hub-staging.minivelos.workers.dev"])
                .absoluteString,
            "https://slicc-tray-hub-staging.minivelos.workers.dev/api/flags"
        )
        for bogus in ["", "not a url", "file:///etc/passwd", "javascript:alert(1)"] {
            XCTAssertEqual(
                RemoteFeatureFlags.endpoint(environment: ["WORKER_BASE_URL": bogus]).absoluteString,
                "https://www.sliccy.ai/api/flags",
                bogus
            )
        }
    }
}

/// The fetch closure is `@Sendable`, so the request it saw is handed back
/// through a lock rather than a captured `var`.
private final class RequestBox: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: URLRequest?

    var request: URLRequest? { lock.withLock { stored } }

    func set(_ request: URLRequest) { lock.withLock { stored = request } }
}
