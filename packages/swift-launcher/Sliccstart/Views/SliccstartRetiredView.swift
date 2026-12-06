import SwiftUI

/// The final Sliccstart's window, also shown in Settings → Sliccy.
///
/// A Mac that can run Sliccy sees *Sliccstart is retired*: the automatic
/// installation's progress (with retry and a manual download), then
/// **Open Sliccy** and the optional reveal-for-removal flow. Every other Mac
/// sees *Use SLICC in your browser*. Behavior lives in
/// ``SliccstartRetirement``; this only draws its ``SliccstartRetirement/Phase``.
struct SliccstartRetiredView: View {
    var retirement: SliccstartRetirement
    /// Sessions the previous Sliccstart left running and this one reattached.
    var runningSessions: [AppTarget] = []
    var onStopSession: (AppTarget) -> Void = { _ in }
    @State private var confirmRemoval = false

    static let retiredTitle = "Sliccstart is retired"
    static let retiredMessage =
        "SLICC continues in Sliccy, the native Mac app that replaces Sliccstart. Sliccstart no longer starts SLICC sessions."
    static let browserTitle = "Use SLICC in your browser"
    static let browserMessage =
        "Sliccstart is retired and no longer starts SLICC sessions. "
        + "Sliccy requires macOS \(SliccyRelease.minimumOSMajor) or newer and Apple silicon. "
        + "On this Mac, SLICC 7 runs in your web browser instead."

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            if retirement.isSupported {
                supported
            } else {
                unsupported
            }
            if retirement.linkOpenFailed {
                Text("Your web browser could not be opened. Visit www.sliccy.ai to continue.")
                    .font(.caption)
                    .foregroundStyle(.red)
            }
            if !runningSessions.isEmpty {
                RunningSessionsList(sessions: runningSessions, onStop: onStopSession)
            }
        }
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .fixedSize(horizontal: false, vertical: true)
        .alert("Remove Sliccstart?", isPresented: $confirmRemoval) {
            Button("Cancel", role: .cancel) {}
            Button("Reveal Sliccstart in Finder") { Task { await retirement.offer.revealSliccstartForRemoval() } }
        } message: {
            Text(
                "Sliccy must still be running. Finder will select only this installed Sliccstart app. "
                    + "Quit Sliccstart yourself and move that app to Trash if you choose. "
                    + "No settings or profiles are removed, and no default-browser setting is changed."
            )
        }
    }

    private func header(symbol: String, title: String, message: String) -> some View {
        VStack(alignment: .leading, spacing: 6) {
            Image(systemName: symbol)
                .font(.system(size: 28))
                .foregroundStyle(.tint)
                .accessibilityHidden(true)
            Text(title)
                .font(.title2.weight(.semibold))
            Text(message)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: - Unsupported Macs

    @ViewBuilder
    private var unsupported: some View {
        header(symbol: "globe", title: Self.browserTitle, message: Self.browserMessage)
        Button("Open SLICC in Your Browser") { retirement.openInBrowser() }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .accessibilityIdentifier("open-slicc-in-browser")
        Text("Opens www.sliccy.ai/7/ in your default browser.")
            .font(.caption)
            .foregroundStyle(.secondary)
    }

    // MARK: - Macs that run Sliccy

    @ViewBuilder
    private var supported: some View {
        header(symbol: "shippingbox", title: Self.retiredTitle, message: Self.retiredMessage)
        switch retirement.phase {
        case .unsupported:
            EmptyView()
        case .checking:
            progress("Checking for Sliccy…")
        case .installing(let status):
            progress(status)
            Text("Sliccstart is installing the verified Sliccy \(SliccyRelease.version) release into ~/Applications.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            manualDownloadButton("Download Manually Instead…")
        case .paused:
            Text("Automatic installation is paused. Download Sliccy, then move it to your Applications folder.")
                .fixedSize(horizontal: false, vertical: true)
            manualDownloadButton("Download Sliccy…")
        case .failed(let message):
            Text(message)
                .font(.caption)
                .foregroundStyle(.red)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Button("Try Again") { Task { await retirement.retry() } }
                    .accessibilityIdentifier("retry-sliccy-install")
                manualDownloadButton("Download Sliccy…")
            }
        case .notInstalled:
            Text("Sliccy is not installed.")
            HStack {
                Button("Install Sliccy") { Task { await retirement.retry() } }
                    .accessibilityIdentifier("install-sliccy")
                manualDownloadButton("Download Sliccy…")
            }
        case .installed:
            installed
        }
    }

    private func progress(_ status: String) -> some View {
        HStack(spacing: 8) {
            ProgressView().controlSize(.small)
            Text(status).font(.callout)
        }
    }

    private func manualDownloadButton(_ title: String) -> some View {
        Button(title) { retirement.openManualDownload() }
            .accessibilityIdentifier("download-sliccy-manually")
            .help("Opens www.sliccy.ai/download/sliccy.dmg in your web browser.")
    }

    @ViewBuilder
    private var installed: some View {
        let offer = retirement.offer
        Text("Sliccy \(offer.installedVersion ?? SliccyRelease.version) is installed. Open it to continue with SLICC.")
            .fixedSize(horizontal: false, vertical: true)
        Button(offer.isLaunching ? "Opening…" : "Open Sliccy") { offer.openInstalledApp() }
            .buttonStyle(.borderedProminent)
            .controlSize(.large)
            .disabled(offer.isLaunching)
            .accessibilityIdentifier("open-sliccy")
        if let error = offer.routeError ?? offer.discoveryError {
            Text(error)
                .font(.caption)
                .foregroundStyle(.red)
                .fixedSize(horizontal: false, vertical: true)
        }
        if offer.launchSucceeded {
            Button("Remove Sliccstart…") { confirmRemoval = true }
            Text("Optional. Finder selects this copy of Sliccstart; you choose whether to quit it and move it to the Trash.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
        }
        if let instruction = offer.removalInstruction {
            Text(instruction)
                .font(.caption)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
        }
        if retirement.sliccstartIsDefaultBrowser {
            Text("Sliccstart is still your default web browser and hands every link to Sliccy.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            Button(retirement.isMakingSliccyDefault ? "Waiting for macOS…" : "Make Sliccy the Default Browser") {
                Task { await retirement.makeSliccyDefaultBrowser() }
            }
            .disabled(retirement.isMakingSliccyDefault)
            .accessibilityIdentifier("make-sliccy-default-browser")
        }
    }
}

/// Sessions that outlived the update. They keep running until stopped.
struct RunningSessionsList: View {
    let sessions: [AppTarget]
    let onStop: (AppTarget) -> Void

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Divider()
            Text("Still running")
                .font(.callout.weight(.semibold))
            Text("Sessions started before this update keep running until you stop them.")
                .font(.caption)
                .foregroundStyle(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(sessions) { target in
                HStack(spacing: 8) {
                    Image(nsImage: target.icon)
                        .resizable()
                        .frame(width: 16, height: 16)
                        .accessibilityHidden(true)
                    Text(target.name)
                    Spacer()
                    Button("Stop") { onStop(target) }
                        .controlSize(.small)
                        .help("End the SLICC session running in \(target.name).")
                }
            }
        }
    }
}
