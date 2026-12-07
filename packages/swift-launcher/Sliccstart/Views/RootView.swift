import AppUpdater
import SwiftUI

/// The launcher window's content. The final Sliccstart starts no sessions, so
/// this is the retired screen (``SliccstartRetiredView``) over the update
/// footer, plus the timers that keep reattached sessions honest.
///
/// Extracted from `SliccstartApp`'s `WindowGroup` so it is a `View` — an
/// `App`'s `Scene` cannot be rendered, so as long as this lived inline none of
/// it could be reached by a test. Every callback here is one line into
/// ``LauncherModel`` or ``SliccstartRetirement``, which is where the behavior
/// (and its tests) live.
struct RootView: View {
    @Bindable var model: LauncherModel
    @ObservedObject var appUpdater: AppUpdater
    var retirement = SliccstartRetirement(offer: SliccyOffer())
    /// Injected so a test renders the same footer a packaged build shows;
    /// a test process is never a bundled `.app`.
    var isBundledBuild: Bool = SliccBootstrapper.isBundled

    private let runtimeRefreshTimer = Timer.publish(every: 2, on: .main, in: .common).autoconnect()
    // Re-advertise a still-running leader well inside the sync store's 12h TTL
    // so a continuously-open leader is never pruned from other devices.
    private let sessionRepublishTimer = Timer.publish(every: 4 * 60 * 60, on: .main, in: .common)
        .autoconnect()

    private var isUpdateDownloaded: Bool {
        if case .downloaded = appUpdater.state { return true }
        return false
    }

    var body: some View {
        content
            .task {
                // Reattach what the previous Sliccstart left running while
                // Sliccy installs; neither waits for the other.
                async let retiring: Void = retirement.begin()
                await model.initialize()
                await retiring
            }
            .onAppear { model.permission.startWatchingForGrant() }
            .onDisappear { model.permission.stopWatchingForGrant() }
            .onReceive(runtimeRefreshTimer) { _ in
                model.runtimeTick(isUpdateDownloaded: isUpdateDownloaded)
            }
            .onReceive(
                NotificationCenter.default.publisher(
                    for: NSApplication.didBecomeActiveNotification)
            ) { _ in
                model.refreshRuntimeStatesOnActivate()
                Task { await retirement.refresh() }
            }
            .onChange(of: model.process.leaderJoinUrl) { oldValue, newValue in
                model.leaderJoinUrlChanged(newValue, previous: oldValue)
            }
            .onReceive(sessionRepublishTimer) { _ in model.republishLeaderSession() }
            .onChange(of: model.permission.isGranted) { model.appManagementPermissionChanged() }
            .alert("Sliccstart", isPresented: $model.showAlert) {
                Button("OK") {}
            } message: {
                Text(model.alertMessage ?? "")
            }
            .alert("Enable Debug Build", isPresented: $model.showDebugBuildDialog) {
                Button("Cancel", role: .cancel) { model.cancelDebugBuild() }
                Button("Create Debug Build") {
                    Task { await model.confirmDebugBuild() }
                }
            } message: {
                if let target = model.debugBuildTarget {
                    Text(RootView.debugBuildPrompt(for: target))
                }
            }
            .alert("Restart App for SLICC?", isPresented: $model.showElectronRestartDialog) {
                Button("Cancel", role: .cancel) { model.cancelElectronRestart() }
                Button("Restart") { model.confirmElectronRestart() }
            } message: {
                if let target = model.electronRestartTarget {
                    Text(RootView.electronRestartPrompt(for: target))
                }
            }
    }

    private var content: some View {
        VStack(spacing: 0) {
            SliccstartRetiredView(
                retirement: retirement,
                runningSessions: model.runningSessions,
                onStopSession: { model.stopSession($0) }
            )
            Spacer(minLength: 0)
            Divider()
            HStack {
                UpdateButton(
                    appUpdater: appUpdater,
                    updateCheckStatus: model.updateCheckStatus,
                    hasRecentAgentActivity: model.hasRecentAgentActivity,
                    isBundledBuild: isBundledBuild,
                    onCheckForUpdates: { model.checkForUpdates() },
                    onUpdate: nil,
                    onBeginUpdate: { model.beginAppUpdate() }
                )
                if let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String {
                    Text("v\(version)")
                        .font(.caption2)
                        .foregroundStyle(.tertiary)
                }
                Spacer()
            }
            .padding(.horizontal, 12).padding(.vertical, 6)
        }
    }

    // Prompt copy lives in static functions so it is assertable without a
    // presented alert — SwiftUI builds alert content lazily, and nothing
    // renders it off-screen.

    static func debugBuildPrompt(for target: AppTarget) -> String {
        """
        \(target.name) has remote debugging disabled.

        Create a debug build in ~/Applications that enables SLICC to connect?

        This will:
        • Copy the app to ~/Applications/\(target.name) Debug.app
        • Patch Electron fuses
        • Bypass CDP auth checks
        • Ad-hoc sign the result
        """
    }

    static func electronRestartPrompt(for target: AppTarget) -> String {
        """
        \(target.name) is already running without a known SLICC debug port.

        Sliccstart can quit and reopen it with remote debugging enabled.
        """
    }
}
