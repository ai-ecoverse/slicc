import AppUpdater
import SwiftUI

/// The footer's update control: check for a Sliccstart update, then restart
/// into a downloaded one. Shared by the retired window and the app list.
struct UpdateButton: View {
    @ObservedObject var appUpdater: AppUpdater
    let updateCheckStatus: UpdateCheckStatus
    let hasRecentAgentActivity: Bool
    /// Whether this build carries a bundled SLICC runtime, i.e. whether the
    /// in-app updater applies at all. Injected because a test process is never
    /// a bundled `.app`.
    var isBundledBuild: Bool
    let onCheckForUpdates: () -> Void
    /// Re-run the runtime bootstrap of an unbundled build. `nil` hides the
    /// button: the retired window refuses a runtime update.
    let onUpdate: (() -> Void)?
    let onBeginUpdate: () -> Void

    var body: some View {
        if isBundledBuild {
            fullUpdateButton
        } else if let onUpdate {
            Button("Update") { onUpdate() }
                .buttonStyle(.borderless).font(.caption)
                .accessibilityIdentifier("update")
        }
    }

    @ViewBuilder
    private var fullUpdateButton: some View {
        if let bundle = downloadedUpdateBundle {
            if let version = bundle.infoDictionary?["CFBundleShortVersionString"] as? String, !version.isEmpty {
                Button("Restart to Update to v\(version)") {
                    onBeginUpdate()
                    appUpdater.install(bundle)
                }
                .buttonStyle(.borderless).font(.caption)
                .foregroundStyle(fullUpdateTint)
                .accessibilityIdentifier("restart-to-update")
            } else {
                Button("Restart to Update") {
                    onBeginUpdate()
                    appUpdater.install(bundle)
                }
                .buttonStyle(.borderless).font(.caption)
                .foregroundStyle(fullUpdateTint)
                .accessibilityIdentifier("restart-to-update")
            }
        } else {
            checkForUpdatesButton
        }
    }

    @ViewBuilder
    private var checkForUpdatesButton: some View {
        Button(updateCheckStatus.buttonTitle) { onCheckForUpdates() }
            .buttonStyle(.borderless).font(.caption)
            .disabled(!updateCheckStatus.allowsRetry)
            .foregroundStyle(updateCheckStatusTint)
            .help(updateCheckStatus.detail ?? "")
            .accessibilityIdentifier("check-for-updates")
    }

    private var updateCheckStatusTint: AnyShapeStyle {
        switch updateCheckStatus {
        case .idle:
            return AnyShapeStyle(.primary)
        case .checking, .upToDate:
            return AnyShapeStyle(.secondary)
        case .noInstallableRelease, .translocated, .rateLimited:
            return AnyShapeStyle(Color.orange)
        case .failed:
            return AnyShapeStyle(Color.red)
        }
    }

    /// Whether restarting into a staged update should be encouraged right now.
    ///
    /// Split out of the computed tint so every branch is assertable: the
    /// restart button is `.borderless`, which macOS renders through AppKit,
    /// and an AppKit-backed control draws nothing under `ImageRenderer` — so a
    /// render comparison cannot see this at all. (A test that only rendered
    /// the two states passed while the tint was unreachable; see
    /// `AppListViewRenderTests`.)
    enum UpdateAffordance: Equatable {
        /// Nothing is mid-run; restarting is safe to suggest.
        case ready
        /// An agent has been active recently — restarting would interrupt it.
        case discouraged
    }

    static func updateAffordance(hasRecentAgentActivity: Bool) -> UpdateAffordance {
        hasRecentAgentActivity ? .discouraged : .ready
    }

    private var fullUpdateTint: AnyShapeStyle {
        switch Self.updateAffordance(hasRecentAgentActivity: hasRecentAgentActivity) {
        case .discouraged:
            return AnyShapeStyle(.secondary)
        case .ready:
            return AnyShapeStyle(Color.green)
        }
    }

    private var downloadedUpdateBundle: Bundle? {
        if case .downloaded(_, _, let bundle) = appUpdater.state { return bundle }
        return nil
    }
}
