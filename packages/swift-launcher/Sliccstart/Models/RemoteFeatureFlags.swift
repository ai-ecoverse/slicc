import Foundation

/// Central feature flags, read from the worker's `GET /api/flags`.
///
/// The values come from `FEATURE_FLAGS` in
/// `packages/cloudflare-worker/wrangler.jsonc`, served by
/// `packages/cloudflare-worker/src/flags.ts` (after the SLICC 6 archive, by
/// the hub in sliccy-ai). Sliccstart reads them only as kill switches, so
/// anything short of a clear answer resolves to the bundled default instead
/// of blocking: no network, an HTTP error, an unreadable body, or a missing
/// key.
///
/// Every id read here is also registered in the webapp's flag registry
/// (`packages/webapp/src/core/feature-flags.ts`), which `lint:dead-flags`
/// requires of every `FEATURE_FLAGS` key.
struct RemoteFeatureFlags: Sendable {
    /// Pauses the automatic Sliccy installation when the worker says "off".
    /// Bundled default ON.
    static let autoInstallSliccy = "sliccstart-auto-install-sliccy"

    /// The values that mean "on". Mirrors `ENABLED_VALUES` in
    /// `packages/webapp/src/core/feature-flags.ts`, so the worker's one value
    /// means the same thing to every reader.
    static let enabledValues: Set<String> = ["1", "on", "true"]

    /// Short: the answer only decides whether an installation starts now.
    static let timeout: TimeInterval = 5

    typealias Fetch = @Sendable (URLRequest) async throws -> (status: Int, body: Data)

    let endpoint: URL
    private let fetch: Fetch

    init(endpoint: URL = RemoteFeatureFlags.endpoint(), fetch: @escaping Fetch = RemoteFeatureFlags.liveFetch) {
        self.endpoint = endpoint
        self.fetch = fetch
    }

    /// `https://www.sliccy.ai/api/flags`, or the same path on
    /// `WORKER_BASE_URL` (the override `SliccProcess.standaloneBrowserEnv`
    /// already honors) so QA can point a build at the staging worker.
    static func endpoint(environment: [String: String] = ProcessInfo.processInfo.environment) -> URL {
        let fallback = URL(string: SliccProcess.defaultWorkerBaseUrl)!
        var base = fallback
        if let raw = environment["WORKER_BASE_URL"], let url = URL(string: raw),
            let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http",
            let host = url.host, !host.isEmpty
        {
            base = url
        }
        return base.appendingPathComponent("api").appendingPathComponent("flags")
    }

    /// The flag's value, or `fallback` when the worker gives no clear answer.
    func isEnabled(_ id: String, fallback: Bool = true) async -> Bool {
        var request = URLRequest(url: endpoint, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: Self.timeout)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        do {
            let response = try await fetch(request)
            return Self.resolve(id, status: response.status, body: response.body, fallback: fallback)
        } catch {
            return fallback
        }
    }

    /// Reads one id from an `/api/flags` response (`{ float, flags }`).
    static func resolve(_ id: String, status: Int, body: Data, fallback: Bool) -> Bool {
        guard status == 200,
            let payload = try? JSONDecoder().decode(Payload.self, from: body),
            let value = payload.flags[id]
        else { return fallback }
        return enabledValues.contains(value)
    }

    private struct Payload: Decodable {
        let flags: [String: String]
    }

    static let liveFetch: Fetch = { request in
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = RemoteFeatureFlags.timeout
        configuration.timeoutIntervalForResource = RemoteFeatureFlags.timeout * 2
        let session = URLSession(configuration: configuration)
        defer { session.finishTasksAndInvalidate() }
        let (data, response) = try await session.data(for: request)
        return ((response as? HTTPURLResponse)?.statusCode ?? 0, data)
    }
}
