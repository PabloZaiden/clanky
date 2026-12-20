import SwiftUI
#if os(iOS)
import UIKit
#endif

@main
enum ClankyEntry {
    @MainActor static func main() {
        #if os(macOS)
        TailscaleServeSession.runIfRequested()
        #endif
        ClankyApp.main()
    }
}

struct ClankyApp: App {
    @StateObject private var model = AppModel()
    #if os(iOS)
    @UIApplicationDelegateAdaptor(ClankyApplicationDelegate.self) private var appDelegate
    #endif
    #if os(macOS)
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var updater = AppUpdater()
    #endif

    var body: some Scene {
        WindowGroup {
            BrowserWindow()
                .environmentObject(model)
                #if os(macOS)
                .environmentObject(model.controller)
                #endif
                .task {
                    #if os(macOS)
                    appDelegate.model = model
                    #endif
                    await model.start()
                }
        }
        #if os(macOS)
        .defaultSize(width: 1200, height: 800)
        .windowStyle(.hiddenTitleBar)
        .commands {
            ControllerCommands(controller: model.controller)
            ClankySettingsCommands()
            CommandLineToolCommands()
            AppUpdateCommands(updater: updater)
        }
        #endif
        #if os(macOS)
        Window("Update Settings", id: "update-settings") {
            AppUpdateSettings(updater: updater)
        }
        .windowResizability(.contentSize)
        #endif
    }
}

#if os(iOS)
@MainActor
final class ClankyApplicationDelegate: NSObject, UIApplicationDelegate {
    func application(_ application: UIApplication, configurationForConnecting session: UISceneSession,
                     options: UIScene.ConnectionOptions) -> UISceneConfiguration {
        let configuration = UISceneConfiguration(name: nil, sessionRole: session.role)
        if session.role == .windowApplication {
            configuration.delegateClass = ClankySceneDelegate.self
        }
        return configuration
    }
}

@MainActor
final class ClankySceneDelegate: NSObject, UIWindowSceneDelegate, ObservableObject {
    private static let safeThemeAction = "open-without-theme"
    private static let startLiveVoiceAction = "start-live-voice"
    @Published private(set) var safeThemeRequested = false
    @Published private(set) var pendingHomeLiveVoiceID: UUID?

    func scene(_ scene: UIScene, willConnectTo session: UISceneSession, options: UIScene.ConnectionOptions) {
        switch options.shortcutItem?.type {
        case Self.safeThemeAction:
            safeThemeRequested = true
        case Self.startLiveVoiceAction:
            requestHomeLiveVoice()
        default:
            break
        }
    }

    func windowScene(_ windowScene: UIWindowScene, performActionFor shortcutItem: UIApplicationShortcutItem) async -> Bool {
        switch shortcutItem.type {
        case Self.safeThemeAction:
            safeThemeRequested = true
            return true
        case Self.startLiveVoiceAction:
            requestHomeLiveVoice()
            return true
        default:
            return false
        }
    }

    func takeSafeThemeRequest() -> Bool {
        guard safeThemeRequested else { return false }
        safeThemeRequested = false
        return true
    }

    func requestHomeLiveVoice(_ id: UUID = UUID()) {
        pendingHomeLiveVoiceID = id
    }

    func acknowledgeHomeLiveVoice(_ id: String) {
        guard pendingHomeLiveVoiceID?.uuidString == id else { return }
        pendingHomeLiveVoiceID = nil
    }

    func clearPendingHomeLiveVoice() {
        pendingHomeLiveVoiceID = nil
    }
}
#endif

#if os(macOS)
private struct ClankySettingsCommands: Commands {
    var body: some Commands {
        CommandGroup(replacing: .appSettings) {
            Button("Settings...") {
                // Resolve the responder at invocation; scene focus can lag behind WebKit window changes.
                if !NSApp.sendAction(#selector(BrowserWebView.openClankySettings(_:)), to: nil, from: nil) {
                    let alert = NSAlert()
                    alert.messageText = "Clanky Settings is unavailable"
                    alert.informativeText = "Select a Clanky window and try again."
                    alert.runModal()
                }
            }
                .keyboardShortcut(",", modifiers: .command)
            Button("Open Without Theme") {
                let windows = [NSApp.keyWindow?.sheetParent ?? NSApp.keyWindow, NSApp.mainWindow].compactMap { $0 }
                    + NSApp.orderedWindows.filter(\.isVisible)
                for window in windows {
                    guard let view = window.contentView, let browser = BrowserWebView.browser(in: view) else { continue }
                    browser.openWithoutTheme()
                    return
                }
                NSLog("Clanky could not find a browser window for theme recovery.")
                NSSound.beep()
            }
        }
    }
}
#endif

struct BrowserWindow: View {
    @EnvironmentObject private var app: AppModel
    @State private var windowModePath: String?
    #if os(iOS)
    @EnvironmentObject private var sceneDelegate: ClankySceneDelegate
    #elseif os(macOS)
    @EnvironmentObject private var controller: LocalController
    #endif

    var body: some View {
        Group {
            if let origin = app.origin {
                #if os(iOS)
                BrowserSession(
                    origin: origin,
                    app: app,
                    sceneDelegate: sceneDelegate,
                    preservedModePath: windowModePath,
                    onConnectionModeChanged: { windowModePath = $0 }
                )
                    .id(origin)
                #else
                BrowserSession(
                    origin: origin,
                    app: app,
                    preservedModePath: windowModePath,
                    onConnectionModeChanged: { windowModePath = $0 }
                )
                    .id(origin)
                #endif
            } else if let error = app.error {
                ContentUnavailableView {
                    Label("Unable to start Clanky", systemImage: "exclamationmark.triangle")
                } description: {
                    Text(error)
                } actions: {
                    Button("Retry") { Task { await app.start() } }
                }
            } else {
                ProgressView("Opening Clanky…")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        #if os(macOS)
        .alert("Local Controller", isPresented: Binding(
            get: { controller.error != nil },
            set: { if !$0 { controller.error = nil } }
        )) {
            Button("OK") { controller.error = nil }
        } message: {
            Text(controller.error ?? "")
        }
        #endif
    }
}

private struct BrowserSession: View {
    @EnvironmentObject private var app: AppModel
    @Environment(\.scenePhase) private var scenePhase
    @State private var sceneID = UUID()
    @StateObject private var browser: BrowserModel
    #if os(iOS)
    @ObservedObject private var sceneDelegate: ClankySceneDelegate
    @ObservedObject private var launchActions = IOSLaunchActions.shared
    #endif

    #if os(iOS)
    init(
        origin: URL,
        app: AppModel,
        sceneDelegate: ClankySceneDelegate,
        preservedModePath: String? = nil,
        onConnectionModeChanged: @escaping @MainActor (String) -> Void = { _ in }
    ) {
        self._sceneDelegate = ObservedObject(wrappedValue: sceneDelegate)
        let initialURL = preservedModePath.map { $0.isEmpty ? origin : origin.appendingPathComponent($0) }
        _browser = StateObject(wrappedValue: BrowserModel(
            origin: origin,
            initialURL: initialURL,
            controllerTrust: nil,
            onEndpointChanged: { [weak app] endpoint in
                app?.setConnectedEndpoint(endpoint)
            },
            onConnectionModeChanged: onConnectionModeChanged,
            isFrontendAlignmentReady: { [weak app] in
                app?.frontendAlignmentReady ?? false
            },
            currentAssetRoot: { [weak app] in
                app?.activeAssetRoot
            },
            onScreenAwakeChanged: { [weak app] browserID, awake in
                app?.setScreenAwake(awake, for: browserID)
            },
            peekPendingHomeLiveVoice: { [weak sceneDelegate] in
                sceneDelegate?.pendingHomeLiveVoiceID?.uuidString
            },
            acknowledgePendingHomeLiveVoice: { [weak sceneDelegate] id in
                sceneDelegate?.acknowledgeHomeLiveVoice(id)
            },
            ensureAssets: {
                try await app.ensureAssets()
                guard app.origin == origin else { throw CancellationError() }
            }
        ))
    }
    #else
    init(
        origin: URL,
        app: AppModel,
        preservedModePath: String? = nil,
        onConnectionModeChanged: @escaping @MainActor (String) -> Void = { _ in }
    ) {
        let initialURL: URL?
        if let preservedModePath {
            initialURL = preservedModePath.isEmpty ? origin : origin.appendingPathComponent(preservedModePath)
        } else {
            initialURL = app.controller.running ? origin.appendingPathComponent("local/") : nil
        }
        _browser = StateObject(wrappedValue: BrowserModel(
            origin: origin,
            initialURL: initialURL,
            controllerTrust: { app.controller.trust?.decision($0) },
            onEndpointChanged: { [weak app] endpoint in
                app?.setConnectedEndpoint(endpoint)
            },
            onConnectionModeChanged: onConnectionModeChanged,
            isFrontendAlignmentReady: { [weak app] in
                app?.frontendAlignmentReady ?? false
            },
            currentAssetRoot: { [weak app] in
                app?.activeAssetRoot
            },
            onScreenAwakeChanged: { _, _ in },
            ensureAssets: {
                try await app.ensureAssets()
                guard app.origin == origin else { throw CancellationError() }
            }
        ))
    }
    #endif

    var body: some View {
        browserContent
        .onAppear {
            #if os(iOS)
            if sceneDelegate.takeSafeThemeRequest() { browser.openWithoutTheme() }
            #endif
            app.setScenePhase(scenePhase, for: sceneID)
            browser.setScenePhase(scenePhase)
            browser.setFrontendAlignmentReady(app.frontendAlignmentReady)
            #if os(iOS)
            deliverLaunchActionsIfActive()
            #endif
        }
        .onChange(of: scenePhase) { _, phase in
            app.setScenePhase(phase, for: sceneID)
            browser.setScenePhase(phase)
            #if os(iOS)
            if phase == .background {
                sceneDelegate.clearPendingHomeLiveVoice()
            } else if phase == .active {
                deliverLaunchActionsIfActive()
            }
            #endif
        }
        .onChange(of: app.frontendAlignmentReady) { _, ready in
            browser.setFrontendAlignmentReady(ready)
        }
        .onChange(of: app.activeAssetRoot) { _, _ in
            browser.activeAssetRootChanged()
        }
        #if os(iOS)
        .onChange(of: sceneDelegate.safeThemeRequested) { _, requested in
            if requested, sceneDelegate.takeSafeThemeRequest() { browser.openWithoutTheme() }
        }
        .onChange(of: sceneDelegate.pendingHomeLiveVoiceID) { _, requested in
            if requested != nil { deliverLaunchActionsIfActive() }
        }
        .onChange(of: launchActions.pendingSiriHomeLiveVoiceID) { _, requested in
            if requested != nil { deliverLaunchActionsIfActive() }
        }
        #endif
        #if os(macOS)
        .onChange(of: app.controller.endpoint) { _, _ in
            Task {
                await app.localControllerChanged()
                browser.localControllerChanged()
            }
        }
        #endif
        .onDisappear {
            app.setScenePhase(.inactive, for: sceneID)
            browser.setScenePhase(.inactive)
        }
        .sheet(item: $browser.popup) { popup in
            PopupContent(webView: popup.webView)
        }
        .alert("Clanky", isPresented: Binding(
            get: { browser.error != nil || app.error != nil },
            set: { if !$0 { browser.error = nil; app.error = nil } }
        )) {
            Button("OK", role: .cancel) { browser.error = nil; app.error = nil }
        } message: {
            Text(browser.error ?? app.error ?? "")
        }
    }

    #if os(iOS)
    private func deliverLaunchActionsIfActive() {
        // Wait until the scene is active so Siri overlays have dismissed and released audio.
        guard scenePhase == .active else { return }
        if let siriRequestID = launchActions.claimSiriHomeLiveVoice() {
            sceneDelegate.requestHomeLiveVoice(siriRequestID)
        }
        if let requestID = sceneDelegate.pendingHomeLiveVoiceID {
            browser.startHomeLiveVoice(requestID: requestID)
        }
    }
    #endif

    @ViewBuilder
    private var browserContent: some View {
        #if os(iOS)
        if #available(iOS 27.1, *) {
            NativeToolbarContent(browser: browser, toolbar: browser.nativeToolbar)
        } else {
            WebView(browser: browser)
                .ignoresSafeArea()
        }
        #else
        WebView(browser: browser)
        #endif
    }
}
