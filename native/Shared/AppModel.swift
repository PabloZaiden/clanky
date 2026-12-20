import Foundation
import Network
import SwiftUI
import WebKit
#if os(iOS)
import UIKit
#endif

@MainActor
final class AppModel: ObservableObject {
    private static let savedPortRetryDelays: [Duration] = [.milliseconds(200), .milliseconds(400)]
    @Published private(set) var origin: URL?
    @Published var error: String?
    @Published private(set) var frontendAlignmentReady = false
    @Published private(set) var activeAssetRoot: URL?
    private var assets: AssetServer?
    private var bundledRoot: URL?
    private var assetRoot: URL?
    private var pendingAlignmentRoot: URL?
    private var retainedAssetRoots: [URL] = []
    private var aligner: FrontendAligner?
    private var connectedEndpoint: URL?
    private var alignmentTask: Task<Void, Never>?
    private var alignmentGeneration = 0
    private var assetID = UUID()
    private var assetRecovery: Task<Void, Error>?
    private var recoveryID = UUID()
    private var assetRecoveryAttempts = 0
    private var lastAssetRecovery: ContinuousClock.Instant?
    private var activeScenes: Set<UUID> = []
    private var starting = false
    #if os(iOS)
    private var screenAwakeBrowsers: Set<UUID> = []
    #endif
    #if os(macOS)
    let controller = LocalController()
    #endif

    func start() async {
        if origin != nil {
            allowAssetRetry()
            recoverAssetsIfActive()
            return
        }
        guard assets == nil, !starting else { return }
        starting = true
        defer { starting = false }
        do {
            let savedPort = UserDefaults.standard.object(forKey: "assetServerPort")
            let port: UInt16?
            if let savedPort {
                guard let number = savedPort as? Int, number >= 1024,
                      let value = UInt16(exactly: number) else {
                    throw NSError(domain: "Clanky", code: 5, userInfo: [
                        NSLocalizedDescriptionKey: "The saved bundled UI port is invalid."
                    ])
                }
                port = value
            } else {
                port = nil
            }
            guard let bundled = Bundle.main.resourceURL?.appendingPathComponent("Web"),
                  FileManager.default.fileExists(atPath: bundled.appendingPathComponent("index.html").path),
                  FileManager.default.fileExists(atPath: bundled.appendingPathComponent("api/index.html").path),
                  FileManager.default.fileExists(atPath: bundled.appendingPathComponent("collaboration/index.html").path) else {
                throw NSError(domain: "Clanky", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: "Bundled web assets are missing. Run the Apple assets build before building the app."
                ])
            }
            bundledRoot = bundled.resolvingSymlinksInPath()
            if aligner == nil {
                do {
                    aligner = FrontendAligner(storage: try FrontendAligner.defaultStorageDirectory())
                } catch {
                    NSLog("Clanky could not initialize frontend alignment storage: %@", error.localizedDescription)
                }
            }
            let initialRoot: URL
            if let aligner {
                initialRoot = await aligner.restoreInitialRoot(bundledRoot: bundled).resolvingSymlinksInPath()
            } else {
                initialRoot = bundled.resolvingSymlinksInPath()
            }
            assetRoot = initialRoot
            activeAssetRoot = initialRoot
            let (server, origin, reassigned) = try await startAssetServer(root: initialRoot, preferredPort: port)
            guard assets === server else { throw CancellationError() }
            guard let selectedPort = origin.port else { throw NWError.posix(.EADDRNOTAVAIL) }
            UserDefaults.standard.set(selectedPort, forKey: "assetServerPort")
            if reassigned {
                NativeDiagnostics.record("asset-port-reassigned")
            }
            error = nil
            #if os(macOS)
            await controller.refreshConnection()
            await controller.startIfEnabled()
            guard assets === server else { throw CancellationError() }
            await server.updateLocalAPI(controller.endpoint)
            #endif
            self.origin = origin
            #if os(iOS)
            if UIDevice.current.userInterfaceIdiom == .phone { NativeDiagnostics.record("app-started") }
            #endif
        } catch {
            await assets?.stop()
            assets = nil
            self.error = "Unable to open the bundled UI: \(error.localizedDescription)"
        }
    }

    private func startAssetServer(
        root: URL,
        preferredPort: UInt16?
    ) async throws -> (server: AssetServer, origin: URL, reassigned: Bool) {
        if let preferredPort {
            var lastPortError: Error?
            var lastAttemptID: UUID?
            for attempt in 0...Self.savedPortRetryDelays.count {
                if attempt > 0 {
                    try await Task.sleep(for: Self.savedPortRetryDelays[attempt - 1])
                    try Task.checkCancellation()
                    guard assetID == lastAttemptID else { throw CancellationError() }
                }
                let server = makeAssetServer(root: root, port: preferredPort)
                let attemptID = assetID
                lastAttemptID = attemptID
                assets = server
                do {
                    let origin = try await server.start()
                    guard assets === server, assetID == attemptID else {
                        await server.stop()
                        throw CancellationError()
                    }
                    return (server, origin, false)
                } catch {
                    let stillCurrent = assets === server && assetID == attemptID
                    await server.stop()
                    if assets === server { assets = nil }
                    guard stillCurrent, assetID == attemptID else { throw CancellationError() }
                    try Task.checkCancellation()
                    guard AssetServer.isPortUnavailableError(error) else { throw error }
                    lastPortError = error
                }
            }
            if let lastPortError {
                NSLog("Clanky saved bundled UI port %u is unavailable (%@); selecting a new local port.",
                      preferredPort, lastPortError.localizedDescription)
            }
        }
        let server = makeAssetServer(root: root, port: nil)
        let attemptID = assetID
        assets = server
        do {
            let origin = try await server.start()
            guard assets === server, assetID == attemptID else {
                await server.stop()
                throw CancellationError()
            }
            return (server, origin, preferredPort != nil)
        } catch {
            await server.stop()
            if assets === server { assets = nil }
            throw error
        }
    }

    private func makeAssetServer(root: URL, port: UInt16?) -> AssetServer {
        let id = UUID()
        assetID = id
        let promotedHandler: @Sendable (URL) -> Void = { [weak self] promotedRoot in
            Task { @MainActor in
                guard let self, self.assetID == id else { return }
                self.handleRootPromoted(promotedRoot)
            }
        }
        let failureHandler: @Sendable (Error) -> Void = { [weak self] failure in
            Task { @MainActor in
                guard let self, self.assetID == id else { return }
                NSLog("Clanky local UI listener stopped: %@", failure.localizedDescription)
                NativeDiagnostics.record("local-server-stopped")
                self.recoverAssetsIfActive()
            }
        }
        #if os(macOS)
        return AssetServer(
            root: root, pendingRoot: pendingAlignmentRoot, retainedRoots: retainedAssetRoots, port: port,
            localAPI: controller.endpoint, onRootPromoted: promotedHandler, onFailure: failureHandler
        )
        #else
        return AssetServer(
            root: root, pendingRoot: pendingAlignmentRoot, retainedRoots: retainedAssetRoots, port: port,
            onRootPromoted: promotedHandler, onFailure: failureHandler
        )
        #endif
    }

    func setScenePhase(_ phase: ScenePhase, for scene: UUID) {
        if phase == .active {
            activeScenes.insert(scene)
            recoverAssetsIfActive()
            if alignmentTask == nil, connectedEndpoint != nil {
                checkFrontendAlignment()
            }
        } else {
            activeScenes.remove(scene)
            if activeScenes.isEmpty {
                assetRecovery?.cancel()
                if phase == .background {
                    assetRecoveryAttempts = 0
                    lastAssetRecovery = nil
                }
            }
        }
    }

    func allowAssetRetry() {
        assetRecoveryAttempts = 0
        lastAssetRecovery = nil
        error = nil
    }

    #if os(iOS)
    func setScreenAwake(_ awake: Bool, for browserID: UUID) {
        if awake {
            screenAwakeBrowsers.insert(browserID)
        } else {
            screenAwakeBrowsers.remove(browserID)
        }
        let disabled = !screenAwakeBrowsers.isEmpty
        if UIApplication.shared.isIdleTimerDisabled != disabled {
            UIApplication.shared.isIdleTimerDisabled = disabled
        }
    }
    #endif

    private func recoverAssetsIfActive() {
        guard origin != nil, !activeScenes.isEmpty else { return }
        Task { @MainActor in
            do {
                try await ensureAssets()
            } catch is CancellationError {
                return
            } catch {
                NSLog("Clanky local UI recovery failed: %@", error.localizedDescription)
                self.error = "Unable to restore the local UI: \(error.localizedDescription)"
            }
        }
    }

    func ensureAssets() async throws {
        if let assetRecovery {
            if !assetRecovery.isCancelled {
                try await assetRecovery.value
                return
            }
            let id = recoveryID
            _ = await assetRecovery.result
            if recoveryID == id { self.assetRecovery = nil }
            try Task.checkCancellation()
            try await ensureAssets()
            return
        }
        let id = UUID()
        recoveryID = id
        let recovery = Task { @MainActor in
            guard let origin = self.origin, let root = self.assetRoot,
                  let port = origin.port.flatMap(UInt16.init(exactly:)) else {
                throw NWError.posix(.ENOTCONN)
            }
            do {
                guard let server = self.assets else { throw NWError.posix(.ENOTCONN) }
                try await server.checkHealth(at: origin)
                try Task.checkCancellation()
                self.error = nil
                return
            } catch {
                try Task.checkCancellation()
                NSLog("Clanky local UI health check failed: %@", error.localizedDescription)
            }
            guard !self.activeScenes.isEmpty else { throw CancellationError() }
            if let last = self.lastAssetRecovery, last.duration(to: .now) >= .seconds(10) {
                self.assetRecoveryAttempts = 0
            }
            guard self.assetRecoveryAttempts < 2 else {
                throw NSError(domain: "Clanky", code: 7, userInfo: [
                    NSLocalizedDescriptionKey: "The local UI could not stay available. Clanky retries when you return to the app."
                ])
            }
            self.assetID = UUID()
            await self.assets?.stop()
            try Task.checkCancellation()
            self.assetRecoveryAttempts += 1
            self.lastAssetRecovery = .now
            let (server, restored, reassigned) = try await self.startAssetServer(root: root, preferredPort: port)
            do {
                try Task.checkCancellation()
                guard self.recoveryID == id, reassigned || restored == origin else { throw CancellationError() }
                try await server.checkHealth(at: restored)
                try Task.checkCancellation()
                guard self.recoveryID == id else { throw CancellationError() }
                self.error = nil
                if reassigned {
                    guard let selectedPort = restored.port else { throw NWError.posix(.EADDRNOTAVAIL) }
                    UserDefaults.standard.set(selectedPort, forKey: "assetServerPort")
                    self.origin = restored
                    NSLog("Clanky local UI listener recovered on a new local port.")
                    NativeDiagnostics.record("asset-port-reassigned")
                } else {
                    NSLog("Clanky local UI listener recovered at its saved origin.")
                    NativeDiagnostics.record("local-server-restarted")
                }
            } catch {
                await server.stop()
                if self.assets === server { self.assets = nil }
                throw error
            }
        }
        assetRecovery = recovery
        defer {
            if recoveryID == id { assetRecovery = nil }
        }
        try await recovery.value
    }

    func setConnectedEndpoint(_ rawEndpoint: String?) {
        let parsed = Self.normalizeControllerEndpoint(rawEndpoint)
        if parsed == connectedEndpoint {
            if parsed != nil, alignmentTask == nil {
                checkFrontendAlignment()
            }
            return
        }
        connectedEndpoint = parsed
        alignmentTask?.cancel()
        alignmentTask = nil
        alignmentGeneration += 1
        pendingAlignmentRoot = nil
        frontendAlignmentReady = false
        let server = assets
        Task { await server?.stageRoot(nil) }
        if parsed != nil {
            checkFrontendAlignment()
        }
    }

    func checkFrontendAlignment() {
        guard let endpoint = connectedEndpoint,
              let aligner,
              let activeRoot = assetRoot,
              let bundledRoot else {
            return
        }
        alignmentTask?.cancel()
        alignmentGeneration += 1
        let generation = alignmentGeneration
        #if os(macOS)
        let trustHandler: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?
        if let localTrust = controller.trust {
            trustHandler = { @Sendable challenge in localTrust.decision(challenge) }
        } else {
            trustHandler = nil
        }
        #else
        let trustHandler: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)? = nil
        #endif
        alignmentTask = Task { [weak self] in
            let outcome = await aligner.alignWithController(
                endpoint: endpoint,
                activeRoot: activeRoot,
                bundledRoot: bundledRoot,
                trust: trustHandler
            )
            await self?.finishFrontendAlignment(
                outcome,
                endpoint: endpoint,
                generation: generation,
                aligner: aligner
            )
        }
    }

    private func finishFrontendAlignment(
        _ outcome: FrontendAlignmentOutcome,
        endpoint: URL,
        generation: Int,
        aligner: FrontendAligner
    ) async {
        guard alignmentGeneration == generation else { return }
        alignmentTask = nil
        guard connectedEndpoint == endpoint else { return }
        switch outcome {
        case .staged(let stagedRoot, let bundledHash, let targetHash, let previousHash):
            let resolved = stagedRoot.resolvingSymlinksInPath()
            let alreadyActive = resolved == assetRoot
            if alreadyActive {
                pendingAlignmentRoot = nil
                frontendAlignmentReady = false
                await assets?.stageRoot(nil)
            } else {
                pendingAlignmentRoot = resolved
                frontendAlignmentReady = true
                await assets?.stageRoot(resolved)
            }
            guard alignmentGeneration == generation, connectedEndpoint == endpoint else { return }
            let liveRoots = await currentLiveRoots()
            guard alignmentGeneration == generation, connectedEndpoint == endpoint else { return }
            await aligner.commitSelection(
                bundledHash: bundledHash,
                activeHash: targetHash,
                previousHash: alreadyActive ? nil : previousHash,
                preserveExistingPrevious: alreadyActive,
                liveRoots: liveRoots
            )
        case .alreadyAligned(let bundledHash, let activeHash):
            pendingAlignmentRoot = nil
            frontendAlignmentReady = false
            await assets?.stageRoot(nil)
            guard alignmentGeneration == generation, connectedEndpoint == endpoint else { return }
            let liveRoots = await currentLiveRoots()
            guard alignmentGeneration == generation, connectedEndpoint == endpoint else { return }
            await aligner.commitSelection(
                bundledHash: bundledHash,
                activeHash: activeHash,
                previousHash: nil,
                preserveExistingPrevious: true,
                liveRoots: liveRoots
            )
        case .unavailable:
            break
        }
    }

    private func currentLiveRoots() async -> Set<URL> {
        var live = await assets?.liveRoots() ?? []
        if let assetRoot { live.insert(assetRoot) }
        if let pendingAlignmentRoot { live.insert(pendingAlignmentRoot) }
        for retained in retainedAssetRoots { live.insert(retained) }
        return live
    }

    private func handleRootPromoted(_ promotedRoot: URL) {
        let resolved = promotedRoot.resolvingSymlinksInPath()
        if let previous = assetRoot, previous != resolved {
            retainedAssetRoots.removeAll { $0 == previous || $0 == resolved }
            retainedAssetRoots.insert(previous, at: 0)
        }
        assetRoot = resolved
        activeAssetRoot = resolved
        if pendingAlignmentRoot == resolved {
            pendingAlignmentRoot = nil
            frontendAlignmentReady = false
        }
    }

    private static func normalizeControllerEndpoint(_ raw: String?) -> URL? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              !trimmed.isEmpty,
              let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              let host = url.host?.lowercased(),
              url.user == nil, url.password == nil else {
            return nil
        }
        if scheme == "https" {
            return url
        }
        if scheme == "http" && (host == "127.0.0.1" || host == "localhost" || host == "::1") {
            return url
        }
        return nil
    }

    func stopAssets() async {
        alignmentTask?.cancel()
        alignmentTask = nil
        alignmentGeneration += 1
        assetRecovery?.cancel()
        recoveryID = UUID()
        assetID = UUID()
        let server = assets
        assets = nil
        origin = nil
        await server?.stop()
    }

    #if os(macOS)
    func localControllerChanged() async {
        await assets?.updateLocalAPI(controller.endpoint)
    }
    #endif
}

@MainActor
struct BrowserPopup: Identifiable {
    let id = UUID()
    let webView: WKWebView
}

#if os(macOS)
@MainActor
final class BrowserWebView: WKWebView {
    weak var settingsBrowser: BrowserModel?

    @objc func openClankySettings(_ sender: Any?) {
        guard let settingsBrowser else {
            NSLog("Clanky Settings has no active browser.")
            NSSound.beep()
            return
        }
        settingsBrowser.openSettings()
    }

    static func browser(in view: NSView) -> BrowserModel? {
        if let webView = view as? BrowserWebView { return webView.settingsBrowser }
        for child in view.subviews {
            if let browser = browser(in: child) { return browser }
        }
        return nil
    }
}
#else
typealias BrowserWebView = WKWebView
#endif

@MainActor
final class BrowserModel: ObservableObject {
    private static let connectionKey = "lastConnectionMode"
    #if os(macOS)
    private static let connectionModes = ["api", "collaboration", "local"]
    #else
    private static let connectionModes = ["api", "collaboration"]
    #endif
    let webView: BrowserWebView
    let origin: URL
    let previews: NativePreviews
    #if os(iOS)
    let nativeToolbar: NativeToolbar
    #elseif os(macOS)
    let nativeContextMenu: NativeContextMenu
    let nativeLiveVoiceMedia: NativeLiveVoiceMedia
    #endif
    @Published var error: String?
    @Published var popup: BrowserPopup?
    private var active = false
    private let ensureAssets: @MainActor () async throws -> Void
    private var assetLoad: Task<Void, Never>?
    private var assetLoadID = UUID()
    private var failedAssetPage: URL?
    private var assetNavigationRetried = false
    // A navigation waiting for the local UI; kept until it is submitted so
    // deactivation does not drop it.
    private var pendingAssetAction: ((WKWebView) -> Void)?
    // Set when the page must be reloaded without user action, e.g. after
    // WebKit terminated it or a local load failed; retried on activation.
    private var needsReload = false
    private var initialURL: URL?
    private let controllerTrust: (@MainActor (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?
    private let alignmentBridge: FrontendAlignmentBridge
    private let currentAssetRoot: @MainActor () -> URL?
    private let onConnectionModeChanged: @MainActor (String) -> Void
    private var loadedAssetRoot: URL?
    private var appAlignmentReady = false
    #if os(iOS)
    private let screenAwakeID = UUID()
    private var capturingMicrophone = false
    private let onScreenAwakeChanged: @MainActor (UUID, Bool) -> Void
    private var pendingHomeLiveVoiceID: String?
    private let launchActionsBridge: LaunchActionsBridge
    #endif

    private var effectiveAlignmentReady: Bool {
        if appAlignmentReady { return true }
        if let loadedAssetRoot, let active = currentAssetRoot(), loadedAssetRoot != active {
            return true
        }
        return false
    }

    init(origin: URL, initialURL: URL? = nil,
         controllerTrust: (@MainActor (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)? = nil,
         onEndpointChanged: @escaping @MainActor (String?) -> Void = { _ in },
         onConnectionModeChanged: @escaping @MainActor (String) -> Void = { _ in },
         isFrontendAlignmentReady: @escaping @MainActor () -> Bool = { false },
         currentAssetRoot: @escaping @MainActor () -> URL? = { nil },
         onScreenAwakeChanged: @escaping @MainActor (UUID, Bool) -> Void = { _, _ in },
         ensureAssets: @escaping @MainActor () async throws -> Void) {
        self.origin = origin
        self.initialURL = initialURL
        self.ensureAssets = ensureAssets
        self.controllerTrust = controllerTrust
        self.currentAssetRoot = currentAssetRoot
        self.onConnectionModeChanged = onConnectionModeChanged
        self.appAlignmentReady = isFrontendAlignmentReady()
        #if os(iOS)
        self.onScreenAwakeChanged = onScreenAwakeChanged
        #endif
        var bridgeReady: @MainActor () -> Bool = isFrontendAlignmentReady
        self.alignmentBridge = FrontendAlignmentBridge(
            origin: origin,
            onEndpointChanged: onEndpointChanged,
            isReady: { bridgeReady() }
        )
        #if os(iOS)
        var peekPendingHomeLiveVoice: @MainActor () -> String? = { nil }
        var acknowledgePendingHomeLiveVoice: @MainActor (String) -> Void = { _ in }
        self.launchActionsBridge = LaunchActionsBridge(
            origin: origin,
            peekHomeLiveVoice: { peekPendingHomeLiveVoice() },
            acknowledgeHomeLiveVoice: { acknowledgePendingHomeLiveVoice($0) }
        )
        #endif
        previews = NativePreviews(origin: origin, trust: { controllerTrust?($0) })
        #if os(iOS)
        nativeToolbar = NativeToolbar(origin: origin)
        #elseif os(macOS)
        nativeContextMenu = NativeContextMenu(origin: origin)
        nativeLiveVoiceMedia = NativeLiveVoiceMedia(origin: origin)
        #endif
        webView = Self.makeWebView(origin: origin, alignmentBridge: alignmentBridge)
        previews.install(in: webView)
        #if os(iOS)
        launchActionsBridge.install(in: webView.configuration.userContentController)
        #elseif os(macOS)
        webView.settingsBrowser = self
        nativeContextMenu.install(in: webView.configuration.userContentController)
        nativeContextMenu.connect(to: webView)
        nativeLiveVoiceMedia.install(in: webView.configuration.userContentController)
        nativeLiveVoiceMedia.connect(to: webView)
        #endif
        connectNativeToolbar()
        bridgeReady = { [weak self] in self?.effectiveAlignmentReady ?? false }
        #if os(iOS)
        peekPendingHomeLiveVoice = { [weak self] in self?.pendingHomeLiveVoiceID }
        acknowledgePendingHomeLiveVoice = { [weak self] id in
            guard let self, self.pendingHomeLiveVoiceID == id else { return }
            self.pendingHomeLiveVoiceID = nil
        }
        #endif
    }

    func controllerTrustDecision(_ challenge: URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)? {
        controllerTrust?(challenge)
    }

    #if os(macOS)
    func openSettings() {
        guard let url = webView.url, url.scheme == origin.scheme,
              url.host == origin.host, url.port == origin.port,
              Self.connectionModes.contains(where: { url.path == "/\($0)" || url.path.hasPrefix("/\($0)/") }) else {
            error = "Connect to a Clanky server before opening Settings."
            return
        }
        webView.callAsyncJavaScript("""
        if (typeof window.clankyOpenSettings !== "function") {
          throw new Error("Clanky Settings is not available yet. Wait for the app to finish loading.");
        }
        window.clankyOpenSettings();
        """, arguments: [:], in: nil, in: .page) { [weak self] result in
            if case .failure(let failure) = result {
                NSLog("Clanky could not open Settings: %@", failure.localizedDescription)
                self?.error = "Unable to open Settings: \(failure.localizedDescription)"
            }
        }
    }

    func localControllerChanged() {
        guard let path = webView.url?.path, path == "/local" || path.hasPrefix("/local/") else { return }
        withAssetsReady { $0.reloadFromOrigin() }
    }
    #endif

    private static func makeWebView(origin: URL, alignmentBridge: FrontendAlignmentBridge) -> BrowserWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .default()
        alignmentBridge.install(in: configuration.userContentController)
        configuration.userContentController.addUserScript(WKUserScript(source: """
        window.webappNativeResourceSaver = {
          saveResource: resource => window.webkit.messageHandlers.clankyDownloads.postMessage(resource)
        };
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        #if os(macOS)
        configuration.userContentController.addUserScript(WKUserScript(source: """
        window.clankyLocalController = window.location.origin === new URL("\(origin.absoluteString)").origin
          && (window.location.pathname === "/local" || window.location.pathname.startsWith("/local/"));
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        #endif
        configuration.mediaTypesRequiringUserActionForPlayback = []
        #if os(iOS)
        configuration.allowsInlineMediaPlayback = true
        if UIDevice.current.userInterfaceIdiom == .phone {
            configuration.userContentController.addUserScript(WKUserScript(
                source: "window.clankySessionDiagnosticsEnabled = true;\n" + NativeDiagnostics.storageProbe,
                injectionTime: .atDocumentStart, forMainFrameOnly: true
            ))
            configuration.userContentController.addScriptMessageHandler(
                NativeDiagnostics(origin: origin), contentWorld: .page, name: NativeDiagnostics.handlerName)
        }
        #endif
        let webView = BrowserWebView(frame: .zero, configuration: configuration)
        NativeClientCredentialLock.install(in: webView, origin: origin)
        // The web UI owns navigation and edge gestures across all native shells.
        webView.allowsBackForwardNavigationGestures = false
        #if os(iOS)
        // The shared web UI owns safe areas; WebKit owns keyboard avoidance.
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        WebKeyboardAccessory.hideFormAccessoryBar()
        #endif
        return webView
    }

    private func connectNativeToolbar() {
        #if os(iOS)
        let view = webView
        nativeToolbar.install(in: view.configuration.userContentController)
        nativeToolbar.connect(to: view) { [weak self, weak view] message in
            guard let self, let view, view === self.webView else { return }
            self.error = message
        }
        nativeToolbar.onHomeActivated = { [weak self] in
            self?.activateFrontendAlignmentAtHome() ?? false
        }
        #endif
    }

    func setFrontendAlignmentReady(_ ready: Bool) {
        appAlignmentReady = ready
        pushFrontendAlignmentReady()
    }

    func activeAssetRootChanged() {
        pushFrontendAlignmentReady()
    }

    private func pushFrontendAlignmentReady() {
        let ready = effectiveAlignmentReady
        webView.callAsyncJavaScript(
            "window.clankySetFrontendAlignmentReady?.(ready);",
            arguments: ["ready": ready],
            in: nil,
            in: .page
        ) { _ in }
    }

    func activateFrontendAlignmentAtHome() -> Bool {
        guard effectiveAlignmentReady,
              let current = webView.url,
              current.scheme == origin.scheme,
              current.host == origin.host,
              current.port == origin.port,
              var components = URLComponents(url: current, resolvingAgainstBaseURL: false) else {
            return false
        }
        components.fragment = nil
        guard let target = components.url else { return false }
        closePopup()
        #if os(iOS)
        nativeToolbar.clear()
        #endif
        error = nil
        withAssetsReady { view in
            view.load(URLRequest(url: target, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30))
        }
        return true
    }

    func loadIfNeeded() {
        if let page = failedAssetPage, active, assetLoad == nil {
            failedAssetPage = nil
            load(page)
            return
        }
        guard webView.navigationDelegate != nil, webView.url == nil,
              assetLoad == nil, active else { return }
        if let pendingAssetAction {
            withAssetsReady(pendingAssetAction)
        } else {
            home()
        }
    }

    func setScenePhase(_ phase: ScenePhase) {
        previews.setScenePhase(phase)
        active = phase == .active
        #if os(iOS)
        if phase == .background {
            pendingHomeLiveVoiceID = nil
        }
        syncScreenAwake()
        #endif
        if active {
            if let pendingAssetAction, assetLoad == nil {
                error = nil
                withAssetsReady(pendingAssetAction)
            } else if needsReload, assetLoad == nil {
                reloadAutomatically()
            }
        } else {
            assetLoad?.cancel()
            assetLoadID = UUID()
            assetLoad = nil
        }
        if active { loadIfNeeded() }
    }

    #if os(iOS)
    func startHomeLiveVoice(requestID: UUID) {
        let id = requestID.uuidString
        pendingHomeLiveVoiceID = id
        closePopup()
        error = nil
        if let url = webView.url,
           url.scheme == origin.scheme,
           url.host == origin.host,
           url.port == origin.port {
            if !webView.isLoading {
                pushPendingHomeLiveVoice()
            }
        } else if webView.url != nil {
            home()
        } else {
            loadIfNeeded()
        }
    }

    private func pushPendingHomeLiveVoice() {
        guard let id = pendingHomeLiveVoiceID else { return }
        webView.callAsyncJavaScript(
            "window.clankyLaunchActions?._notifyHomeLiveVoice?.(id);",
            arguments: ["id": id],
            in: nil,
            in: .page
        ) { _ in }
    }

    func setMicrophoneCapture(_ capturing: Bool) {
        guard capturingMicrophone != capturing else { return }
        capturingMicrophone = capturing
        syncScreenAwake()
    }

    private func syncScreenAwake() {
        onScreenAwakeChanged(screenAwakeID, active && capturingMicrophone)
    }
    #endif

    func contentProcessTerminated() {
        NSLog("Clanky web content process terminated.")
        previews.documentClosed("The owning Clanky page was interrupted.")
        NativeClientCredentialLock.contentProcessTerminated(in: webView)
        NativeDiagnostics.record("web-content-terminated")
        closePopup()
        #if os(macOS)
        nativeLiveVoiceMedia.stopAllSync()
        #else
        setMicrophoneCapture(false)
        nativeToolbar.clear()
        #endif
        error = nil
        needsReload = true
        if active { reloadAutomatically() }
    }

    private func reloadAutomatically() {
        error = nil
        if webView.url == nil {
            home()
        } else {
            withAssetsReady { $0.reload() }
        }
    }

    func navigationFinished() {
        needsReload = false
        failedAssetPage = nil
        assetNavigationRetried = false
        if let url = webView.url,
           url.scheme == origin.scheme,
           url.host == origin.host,
           url.port == origin.port {
            loadedAssetRoot = currentAssetRoot()
        }
        pushFrontendAlignmentReady()
        #if os(iOS)
        pushPendingHomeLiveVoice()
        #endif
    }

    func navigationFailed(_ failure: Error) {
        let native = failure as NSError
        let url = native.userInfo[NSURLErrorFailingURLErrorKey] as? URL
            ?? webView.url
        if native.domain == NSURLErrorDomain,
           [NSURLErrorCannotConnectToHost, NSURLErrorNetworkConnectionLost,
            NSURLErrorTimedOut, NSURLErrorNotConnectedToInternet].contains(native.code),
           let url, url.scheme == origin.scheme, url.host == origin.host, url.port == origin.port,
           !assetNavigationRetried {
            NSLog("Clanky local page load was interrupted; checking the UI listener.")
            assetNavigationRetried = true
            failedAssetPage = url
            error = nil
            loadIfNeeded()
            return
        }
        navigationFailed("Unable to load the page: \(failure.localizedDescription)")
    }

    func navigationFailed(_ message: String) {
        // Keep any pending destination so activation resumes it.
        failedAssetPage = nil
        needsReload = true
        NSLog("Clanky page navigation failed: %@", message)
        error = message
    }

    private func closePopup() {
        popup?.webView.stopLoading()
        popup?.webView.navigationDelegate = nil
        popup?.webView.uiDelegate = nil
        popup = nil
    }

    func home() {
        error = nil
        load(homeURL())
    }

    private func homeURL() -> URL {
        if let initialURL { return initialURL }
        var url = origin
        if let mode = UserDefaults.standard.string(forKey: Self.connectionKey) {
            if Self.connectionModes.contains(mode) {
                url.appendPathComponent(mode + "/")
            } else {
                NSLog("Clanky discarded an unsupported saved connection mode.")
                UserDefaults.standard.removeObject(forKey: Self.connectionKey)
            }
        }
        return url
    }

    func openWithoutTheme() {
        let page = webView.url.flatMap { url in
            url.scheme == origin.scheme && url.host == origin.host && url.port == origin.port ? url : nil
        } ?? homeURL()
        guard var destination = URLComponents(url: page, resolvingAgainstBaseURL: false) else {
            error = "Unable to open Clanky without a theme."
            return
        }
        destination.queryItems = (destination.queryItems ?? []).filter { $0.name != "safe-theme" }
            + [URLQueryItem(name: "safe-theme", value: "1")]
        guard let url = destination.url else {
            error = "Unable to open Clanky without a theme."
            return
        }
        closePopup()
        error = nil
        load(url)
    }

    func load(_ url: URL) {
        withAssetsReady { view in
            view.load(URLRequest(url: url, timeoutInterval: 30))
        }
    }

    private func withAssetsReady(_ action: @escaping (WKWebView) -> Void) {
        pendingAssetAction = action
        guard active else { return }
        assetLoad?.cancel()
        let id = UUID()
        assetLoadID = id
        let view = webView
        assetLoad = Task { @MainActor [weak self, weak view] in
            guard let self, let view else { return }
            defer {
                if self.assetLoadID == id { self.assetLoad = nil }
            }
            do {
                try await self.ensureAssets()
                try Task.checkCancellation()
                guard self.active, view === self.webView, view.navigationDelegate != nil else { return }
                self.pendingAssetAction = nil
                action(view)
            } catch is CancellationError {
                return
            } catch {
                guard view === self.webView, self.active, !Task.isCancelled else { return }
                self.navigationFailed("Unable to restore the local UI: \(error.localizedDescription)")
            }
        }
    }

    func rememberConnection(_ url: URL) {
        guard url.scheme == origin.scheme,
              url.host == origin.host,
              url.port == origin.port else { return }
        initialURL = nil
        if url.path.isEmpty || url.path == "/" || url.path == "/index.html" {
            UserDefaults.standard.removeObject(forKey: Self.connectionKey)
            onConnectionModeChanged("")
        } else if let mode = url.pathComponents.dropFirst().first,
                  Self.connectionModes.contains(mode) {
            UserDefaults.standard.set(mode, forKey: Self.connectionKey)
            onConnectionModeChanged(mode + "/")
        }
    }
}

@MainActor
private final class FrontendAlignmentBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "clankyFrontendAlignment"
    private let origin: URL
    private let onEndpointChanged: @MainActor (String?) -> Void
    private let isReady: @MainActor () -> Bool

    init(
        origin: URL,
        onEndpointChanged: @escaping @MainActor (String?) -> Void,
        isReady: @escaping @MainActor () -> Bool
    ) {
        self.origin = origin
        self.onEndpointChanged = onEndpointChanged
        self.isReady = isReady
        super.init()
    }

    func install(in controller: WKUserContentController) {
        controller.addScriptMessageHandler(self, contentWorld: .page, name: Self.handlerName)
        controller.addUserScript(WKUserScript(source: """
        window.clankyFrontendAlignment = {
          setEndpoint: endpoint => window.webkit.messageHandlers.clankyFrontendAlignment.postMessage({
            action: "setEndpoint",
            endpoint: typeof endpoint === "string" ? endpoint : null
          }),
          isReady: () => window.webkit.messageHandlers.clankyFrontendAlignment.postMessage({
            action: "isReady"
          })
        };
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url,
              url.scheme == origin.scheme,
              url.host == origin.host,
              url.port == origin.port,
              let payload = message.body as? [String: Any],
              let action = payload["action"] as? String else {
            replyHandler(nil, "Frontend alignment is only available from the main Clanky app page.")
            return
        }
        switch action {
        case "setEndpoint":
            let endpoint = payload["endpoint"] as? String
            onEndpointChanged(endpoint)
            replyHandler(true, nil)
        case "isReady":
            replyHandler(isReady(), nil)
        default:
            replyHandler(nil, "Unsupported frontend alignment action.")
        }
    }
}

#if os(iOS)
@MainActor
private final class LaunchActionsBridge: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "clankyLaunchActions"
    private let origin: URL
    private let peekHomeLiveVoice: @MainActor () -> String?
    private let acknowledgeHomeLiveVoice: @MainActor (String) -> Void

    init(
        origin: URL,
        peekHomeLiveVoice: @escaping @MainActor () -> String?,
        acknowledgeHomeLiveVoice: @escaping @MainActor (String) -> Void
    ) {
        self.origin = origin
        self.peekHomeLiveVoice = peekHomeLiveVoice
        self.acknowledgeHomeLiveVoice = acknowledgeHomeLiveVoice
        super.init()
    }

    func install(in controller: WKUserContentController) {
        controller.addScriptMessageHandler(self, contentWorld: .page, name: Self.handlerName)
        controller.addUserScript(WKUserScript(source: """
        (() => {
          const listeners = new Set();
          window.clankyLaunchActions = {
            peekHomeLiveVoice: () => window.webkit.messageHandlers.clankyLaunchActions.postMessage({
              action: "peekHomeLiveVoice"
            }),
            acknowledgeHomeLiveVoice: id => window.webkit.messageHandlers.clankyLaunchActions.postMessage({
              action: "acknowledgeHomeLiveVoice",
              id: typeof id === "string" ? id : ""
            }),
            subscribeHomeLiveVoice: listener => {
              listeners.add(listener);
              return () => listeners.delete(listener);
            },
            _notifyHomeLiveVoice: id => {
              if (typeof id !== "string" || !id) return false;
              for (const listener of [...listeners]) {
                try { listener(id); } catch {}
              }
              return listeners.size > 0;
            }
          };
        })();
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        guard message.frameInfo.isMainFrame,
              let url = message.frameInfo.request.url,
              url.scheme == origin.scheme,
              url.host == origin.host,
              url.port == origin.port,
              let payload = message.body as? [String: Any],
              let action = payload["action"] as? String else {
            replyHandler(nil, "Launch actions are only available from the main Clanky app page.")
            return
        }
        switch action {
        case "peekHomeLiveVoice":
            replyHandler(peekHomeLiveVoice() ?? NSNull(), nil)
        case "acknowledgeHomeLiveVoice":
            if let id = payload["id"] as? String, !id.isEmpty {
                acknowledgeHomeLiveVoice(id)
            }
            replyHandler(true, nil)
        default:
            replyHandler(nil, "Unsupported launch action.")
        }
    }
}
#endif
