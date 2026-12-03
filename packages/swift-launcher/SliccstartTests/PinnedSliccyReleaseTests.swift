import Foundation
import XCTest

@testable import Sliccstart

/// The real installer against the real pinned release: download from GitHub,
/// the pinned SHA-256, a read-only mount, bundle id / version / macOS
/// requirement, `codesign` against the Developer ID requirement, the arm64
/// Mach-O check,
/// `spctl`, quarantine removal and the `RENAME_EXCL` publish.
///
/// Opt-in (`SLICCSTART_VERIFY_PINNED_SLICCY=1`, set by CI's `swift-launcher`
/// job) because it downloads the DMG. It runs the system tools and installs
/// into a private temporary directory. It never launches Sliccy.
final class PinnedSliccyReleaseTests: XCTestCase {
    private var root: URL?

    override func tearDownWithError() throws {
        if let root { try? FileManager.default.removeItem(at: root) }
    }

    func testTheInstallerAcceptsThePinnedRelease() async throws {
        guard ProcessInfo.processInfo.environment["SLICCSTART_VERIFY_PINNED_SLICCY"] == "1" else {
            throw XCTSkip("set SLICCSTART_VERIFY_PINNED_SLICCY=1 to download and verify the pinned Sliccy release")
        }
        guard SliccyOffer.hostIsAppleSilicon else { throw XCTSkip("the pinned release is arm64 only") }

        let root = FileManager.default.temporaryDirectory.appendingPathComponent("pinned-sliccy-\(UUID().uuidString)")
        self.root = root
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        let applications = root.appendingPathComponent("Applications", isDirectory: true)
        var services = SliccyInstaller.Services()
        // Whatever this runner has registered must not stop the check.
        services.existingApplication = { nil }
        // A runner older than the release's macOS requirement still checks
        // everything else; the requirement itself is compared to 26.0.
        let host = ProcessInfo.processInfo.operatingSystemVersion
        let osVersion =
            host.majorVersion >= SliccyRelease.minimumOSMajor
            ? host : OperatingSystemVersion(majorVersion: SliccyRelease.minimumOSMajor, minorVersion: 0, patchVersion: 0)
        let installer = SliccyInstaller(
            directory: applications,
            temporaryDirectory: root,
            osVersion: osVersion,
            isAppleSilicon: true,
            services: services
        )

        let installed = try await installer.install()

        XCTAssertEqual(installed, applications.appendingPathComponent("Sliccy.app"))
        let app = try await SliccyApplicationValidator.validate(installed, exactVersion: SliccyRelease.version, osVersion: osVersion)
        XCTAssertEqual(app.version, SliccyRelease.version)
        let leftovers = try FileManager.default.contentsOfDirectory(atPath: applications.path)
        XCTAssertEqual(leftovers, ["Sliccy.app"], "no staging directory is left behind")
    }
}
