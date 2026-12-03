import Foundation
import XCTest

@testable import Sliccstart

/// The first bytes of Mach-O executables, for the installer fixtures and the
/// architecture check.
enum MachOFixture {
    static let cpuARM64: UInt32 = 0x0100_000C
    static let cpuIntel64: UInt32 = 0x0100_0007

    /// A thin 64-bit Mach-O header, little-endian as Apple silicon and Intel
    /// both write it.
    static func thin(cpu: UInt32, subtype: UInt32 = 0) -> Data {
        var data = Data()
        for word in [MachOArchitecture.thinMagic64, cpu, subtype, 2, 0, 0, 0, 0] {
            data.append(contentsOf: withUnsafeBytes(of: word.littleEndian, Array.init))
        }
        return data
    }

    static let thinArm64 = thin(cpu: cpuARM64)
    static let thinIntel64 = thin(cpu: cpuIntel64, subtype: 3)

    /// A universal binary's header (big-endian `fat_header` and `fat_arch`).
    static func fat(_ cpus: [UInt32], wide: Bool = false) -> Data {
        var data = Data()
        func append(_ word: UInt32) { data.append(contentsOf: withUnsafeBytes(of: word.bigEndian, Array.init)) }
        append(wide ? MachOArchitecture.fatMagic64 : MachOArchitecture.fatMagic)
        append(UInt32(cpus.count))
        for cpu in cpus {
            append(cpu)
            append(0)
            append(0x4000)
            if wide { append(0) }
            append(0x1000)
            if wide { append(0) }
            append(14)
            if wide { append(0) }
        }
        return data
    }
}

final class MachOArchitectureTests: XCTestCase {
    func testThinArm64IsAccepted() {
        XCTAssertTrue(MachOArchitecture.containsArm64(header: MachOFixture.thinArm64))
        XCTAssertTrue(MachOArchitecture.containsArm64(header: MachOFixture.thin(cpu: MachOFixture.cpuARM64, subtype: 1)))
        // Capability bits above the subtype do not change the architecture.
        XCTAssertTrue(MachOArchitecture.containsArm64(header: MachOFixture.thin(cpu: MachOFixture.cpuARM64, subtype: 0x8000_0000)))
    }

    func testUniversalBinariesAreAcceptedOnlyWithAnArm64Slice() {
        XCTAssertTrue(MachOArchitecture.containsArm64(header: MachOFixture.fat([MachOFixture.cpuIntel64, MachOFixture.cpuARM64])))
        XCTAssertTrue(MachOArchitecture.containsArm64(header: MachOFixture.fat([MachOFixture.cpuARM64], wide: true)))
        XCTAssertFalse(MachOArchitecture.containsArm64(header: MachOFixture.fat([MachOFixture.cpuIntel64])))
    }

    func testOtherArchitecturesAndOtherFilesAreRejected() {
        XCTAssertFalse(MachOArchitecture.containsArm64(header: MachOFixture.thinIntel64))
        // arm64e is not what `lipo -verify_arch arm64` accepted either.
        XCTAssertFalse(MachOArchitecture.containsArm64(header: MachOFixture.thin(cpu: MachOFixture.cpuARM64, subtype: 2)))
        XCTAssertFalse(MachOArchitecture.containsArm64(header: Data()))
        XCTAssertFalse(MachOArchitecture.containsArm64(header: Data("#!/bin/sh\necho hi\n".utf8)))
        // A Java class file shares the fat magic; its "slice count" is its version.
        XCTAssertFalse(MachOArchitecture.containsArm64(header: Data([0xCA, 0xFE, 0xBA, 0xBE, 0x00, 0x00, 0x00, 0x41])))
        // Truncated universal header.
        XCTAssertFalse(MachOArchitecture.containsArm64(header: MachOFixture.fat([MachOFixture.cpuARM64]).prefix(12)))
    }

    func testTheFileIsReadFromDisk() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("macho-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: url) }
        try MachOFixture.thinArm64.write(to: url)
        XCTAssertTrue(try MachOArchitecture.containsArm64(at: url))
        try MachOFixture.thinIntel64.write(to: url)
        XCTAssertFalse(try MachOArchitecture.containsArm64(at: url))
        XCTAssertThrowsError(try MachOArchitecture.containsArm64(at: url.appendingPathExtension("missing")))
    }

    /// The test binary itself, when the suite runs on Apple silicon.
    func testTheRunningTestBundleIsRecognized() throws {
        guard SliccyOffer.hostIsAppleSilicon else { throw XCTSkip("needs Apple silicon") }
        #if arch(arm64)
            let executable = try XCTUnwrap(Bundle(for: Self.self).executableURL)
            XCTAssertTrue(try MachOArchitecture.containsArm64(at: executable))
        #else
            throw XCTSkip("the test bundle is not arm64")
        #endif
    }
}
