import Foundation

/// Whether an executable runs natively on Apple silicon, read from its Mach-O
/// header.
///
/// This replaces `lipo -verify_arch arm64`. `/usr/bin/lipo` is one of the
/// developer-tools shims (the same file as `/usr/bin/git` and `/usr/bin/clang`).
/// On a Mac without the Command Line Tools, which is most Macs, it fails and
/// asks to install them. Every Sliccy would then look unverifiable, and the
/// automatic installation would never succeed.
enum MachOArchitecture {
    /// `CPU_TYPE_ARM | CPU_ARCH_ABI64`. The C macro is a cast expression, so
    /// Swift does not import it.
    static let cpuTypeARM64: UInt32 = 0x0100_000C
    /// `CPU_SUBTYPE_ARM64_ALL` and `CPU_SUBTYPE_ARM64_V8`: what `lipo` means by
    /// `arm64`. `arm64e` (2) is not a third-party app architecture.
    static let arm64Subtypes: Set<UInt32> = [0, 1]
    /// `CPU_SUBTYPE_MASK`: the capability bits above the subtype.
    static let subtypeMask: UInt32 = 0xFF00_0000

    static let thinMagic64: UInt32 = 0xFEED_FACF
    static let fatMagic: UInt32 = 0xCAFE_BABE
    static let fatMagic64: UInt32 = 0xCAFE_BABF
    /// A Java class file also begins with `0xCAFEBABE`; no universal binary
    /// holds this many slices.
    static let maxFatSlices: UInt32 = 32

    static func containsArm64(at url: URL) throws -> Bool {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let header = try handle.read(upToCount: 8 + Int(maxFatSlices) * 32) ?? Data()
        return containsArm64(header: header)
    }

    /// The decision, on the first bytes of the file.
    static func containsArm64(header: Data) -> Bool {
        let bytes = [UInt8](header)
        guard let magicBE = word(bytes, 0, bigEndian: true) else { return false }
        if magicBE == fatMagic || magicBE == fatMagic64 {
            guard let count = word(bytes, 4, bigEndian: true), count > 0, count <= maxFatSlices else { return false }
            let stride = magicBE == fatMagic64 ? 32 : 20
            for slice in 0..<Int(count) {
                let base = 8 + slice * stride
                guard let cpu = word(bytes, base, bigEndian: true), let sub = word(bytes, base + 4, bigEndian: true) else {
                    return false
                }
                if isArm64(cpu: cpu, subtype: sub) { return true }
            }
            return false
        }
        for bigEndian in [false, true] where word(bytes, 0, bigEndian: bigEndian) == thinMagic64 {
            guard let cpu = word(bytes, 4, bigEndian: bigEndian), let sub = word(bytes, 8, bigEndian: bigEndian) else { return false }
            return isArm64(cpu: cpu, subtype: sub)
        }
        return false
    }

    private static func isArm64(cpu: UInt32, subtype: UInt32) -> Bool {
        cpu == cpuTypeARM64 && arm64Subtypes.contains(subtype & ~subtypeMask)
    }

    private static func word(_ bytes: [UInt8], _ offset: Int, bigEndian: Bool) -> UInt32? {
        guard offset >= 0, offset + 4 <= bytes.count else { return nil }
        let slice = bytes[offset..<offset + 4]
        let ordered = bigEndian ? Array(slice) : slice.reversed()
        return ordered.reduce(0) { $0 << 8 | UInt32($1) }
    }
}
