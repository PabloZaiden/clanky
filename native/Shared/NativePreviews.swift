import Foundation
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import SafariServices
import UIKit
#endif

enum NativePreviewOwner: Equatable {
    case page(String)
    case session(endpoint: URL, clientID: String, familyID: UUID)

    func accepts(_ bridge: URLComponents) -> Bool {
        guard case let .session(endpoint, _, _) = self else { return true }
        guard let base = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) else { return false }
        return bridge.scheme == (base.scheme == "https" ? "wss" : "ws")
            && bridge.host == base.host && bridge.port == base.port
            && bridge.percentEncodedPath == "\(base.percentEncodedPath)/api/previews/bridge"
    }

    func belongs(to endpoint: URL, clientID: String) -> Bool {
        guard case let .session(ownEndpoint, ownClientID, _) = self else { return false }
        return ownEndpoint == endpoint && ownClientID == clientID
    }
}

@MainActor
final class NativePreviews: NSObject, WKScriptMessageHandlerWithReply {
    private static let localProxies = NSHashTable<NativePreviewProxy>.weakObjects()
    private static let loopbackHosts: Set<String> = ["localhost", "127.0.0.1", "::1", "[::1]"]
    private let origin: URL
    private weak var webView: WKWebView?
    private let trust: @MainActor (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?
    private var activePage: String?
    #if os(macOS)
    private static let windows = NSHashTable<NativePreviews>.weakObjects()
    private static var appPreviews: [String: NativePreviewProxy] = [:]
    private var owner: NativePreviewOwner?
    private var previews: [String: NativePreviewProxy] {
        get { Self.appPreviews }
        set { Self.appPreviews = newValue }
    }
    #else
    private var previews: [String: NativePreviewProxy] = [:]
    private var owner: NativePreviewOwner? { activePage.map(NativePreviewOwner.page) }
    private var backgroundTask = UIBackgroundTaskIdentifier.invalid
    private var backgrounded = false
    #endif

    init(origin: URL,
         trust: @escaping @MainActor (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?) {
        self.origin = origin
        self.trust = trust
        super.init()
        #if os(iOS)
        NotificationCenter.default.addObserver(self, selector: #selector(applicationBackgrounded),
                                              name: UIApplication.didEnterBackgroundNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(applicationForegrounded),
                                              name: UIApplication.willEnterForegroundNotification, object: nil)
        #endif
    }

    func install(in webView: WKWebView) {
        self.webView = webView
        let controller = webView.configuration.userContentController
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "clankyPreviews")
        #if os(macOS)
        let platform = "macos"
        Self.windows.add(self)
        let appLifetimeCapability = "supportsAppLifetime: true,"
        let resetOnPageHide = ""
        #else
        let platform = "ios"
        let appLifetimeCapability = ""
        let resetOnPageHide = """
          window.addEventListener("pagehide", () => {
            postMessage({ type: "reset" }).catch(error => console.error("Unable to close local previews.", error));
          });
        """
        #endif
        controller.addUserScript(WKUserScript(source: """
        (() => {
          if (location.origin !== new URL("\(origin.absoluteString)").origin ||
              !/^\\/(api|local)(\\/|$)/.test(location.pathname)) return;
          const page = crypto.randomUUID();
          const postMessage = body => window.webkit.messageHandlers.clankyPreviews.postMessage({ ...body, page });
          window.clankyPreviews = {
            platform: "\(platform)", supportsOpenPath: true, \(appLifetimeCapability) postMessage,
            publish: (source, previews) => {
              if (source === page) window.dispatchEvent(new CustomEvent("clanky-previews-changed", { detail: previews }));
            }
          };
          const attach = () => postMessage({ type: "attach" })
            .catch(error => console.error("Unable to initialize local previews.", error));
          attach();
          window.addEventListener("pageshow", event => {
            if (event.persisted) attach();
          });
          \(resetOnPageHide)
        })();
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    #if os(macOS)
    static func applicationWillQuit() {
        let existing = Array(appPreviews.values)
        appPreviews.removeAll()
        for preview in existing { preview.stop("Clanky is quitting.") }
    }
    #else
    private func stopAll(_ reason: String, remove: Bool = true) {
        let existing = Array(previews.values)
        if remove { previews.removeAll() }
        for preview in existing { preview.stop(reason) }
        changed()
    }
    #endif

    func documentClosed(_ reason: String) {
        activePage = nil
        #if os(macOS)
        owner = nil
        #else
        stopAll(reason)
        #endif
    }

    func setScenePhase(_ phase: ScenePhase) {
        #if os(iOS)
        if phase == .active {
            backgrounded = false
            endBackgroundTask()
            changed()
        } else if phase == .background, UIApplication.shared.applicationState == .background, !backgrounded {
            backgrounded = true
            guard previews.values.contains(where: { $0.status == "active" || $0.status == "starting" }) else { return }
            backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Finish Clanky preview activity") { [weak self] in
                Task { @MainActor in
                    self?.stopAll("iOS ended background preview activity. Start the preview again in Clanky.", remove: false)
                    self?.endBackgroundTask()
                }
            }
            if backgroundTask == .invalid {
                stopAll("iOS did not allow background preview activity. Start the preview again in Clanky.", remove: false)
            }
        }
        #endif
    }

    #if os(iOS)
    @objc private func applicationBackgrounded() { setScenePhase(.background) }
    @objc private func applicationForegrounded() { setScenePhase(.active) }

    private func endBackgroundTask() {
        guard backgroundTask != .invalid else { return }
        let task = backgroundTask
        backgroundTask = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }
    #endif

    private var ownedPreviews: [NativePreviewProxy] {
        guard let owner else { return [] }
        return previews.values.filter { $0.owner == owner }
    }

    private func changed() {
        #if os(macOS)
        Self.publishAppPreviews()
        #else
        if !previews.values.contains(where: { $0.status == "active" || $0.status == "starting" }) {
            endBackgroundTask()
        }
        publish()
        #endif
    }

    #if os(macOS)
    private static func publishAppPreviews() {
        appPreviews = appPreviews.filter { !$0.value.authorizationEnded }
        for window in windows.allObjects { window.publish() }
    }

    private static func retire(endpoint: URL, clientID: String) {
        for window in windows.allObjects where window.owner?.belongs(to: endpoint, clientID: clientID) == true {
            window.owner = nil
        }
        let retired = appPreviews.values.filter { $0.owner.belongs(to: endpoint, clientID: clientID) }
        for preview in retired { appPreviews.removeValue(forKey: preview.id) }
        for preview in retired { preview.stop("The owning Clanky session closed.") }
        publishAppPreviews()
    }
    #endif

    private func publish() {
        guard let webView, let activePage, let url = webView.url, url.scheme == origin.scheme,
              url.host == origin.host, url.port == origin.port,
              url.path == "/api" || url.path.hasPrefix("/api/") ||
                url.path == "/local" || url.path.hasPrefix("/local/") else { return }
        webView.callAsyncJavaScript(
            """
            if (location.origin === origin && /^\\/(api|local)(\\/|$)/.test(location.pathname)) {
              window.clankyPreviews?.publish(page, previews);
            }
            """,
            arguments: ["origin": origin.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/")),
                        "page": activePage, "previews": ownedPreviews.map(\.snapshot)], in: nil, in: .page
        ) { result in
            if case .failure(let failure) = result {
                NSLog("Clanky could not publish local preview state: %@", failure.localizedDescription)
            }
        }
    }

    private static func isValidPath(_ path: String) -> Bool {
        path.hasPrefix("/") && !path.hasPrefix("//") && !path.contains("\\")
            && path.utf8.count <= 8192 && path.utf8.allSatisfy { $0 >= 32 && $0 != 127 }
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let caller = message.frameInfo.securityOrigin
        guard let webView, message.webView === webView, message.frameInfo.isMainFrame,
              caller.protocol == origin.scheme, caller.host == origin.host, caller.port == origin.port,
              let path = message.frameInfo.request.url?.path,
              path == "/api" || path.hasPrefix("/api/") ||
                path == "/local" || path.hasPrefix("/local/"),
              let body = message.body as? [String: Any], let type = body["type"] as? String,
              let page = body["page"] as? String, UUID(uuidString: page) != nil else {
            replyHandler(nil, "Invalid native preview request.")
            return
        }
        if type == "attach" {
            if activePage != page { documentClosed("The owning Clanky document changed.") }
            activePage = page
            replyHandler(true, nil)
            return
        }
        Task { @MainActor [self] in
            do {
                guard activePage == page else {
                    throw NativePreviewFailure(message: "The owning Clanky document is no longer active.")
                }
                switch type {
                #if os(macOS)
                case "session", "retire":
                    guard let value = body["endpoint"] as? String, value.utf8.count <= 16_384,
                          let base = URLComponents(string: value), let host = base.host,
                          base.scheme == "https" || (base.scheme == "http" && Self.loopbackHosts.contains(host)),
                          base.user == nil, base.password == nil, base.query == nil, base.fragment == nil,
                          !base.percentEncodedPath.hasSuffix("/"), let endpoint = base.url,
                          let clientID = body["clientId"] as? String, !clientID.isEmpty, clientID.utf16.count <= 200 else {
                        throw NativePreviewFailure(message: "Invalid Clanky preview session.")
                    }
                    if type == "retire" {
                        Self.retire(endpoint: endpoint, clientID: clientID)
                    } else {
                        guard let session = body["familyId"] as? String, let familyID = UUID(uuidString: session) else {
                            throw NativePreviewFailure(message: "Invalid Clanky preview session.")
                        }
                        owner = .session(endpoint: endpoint, clientID: clientID, familyID: familyID)
                        publish()
                    }
                    replyHandler(true, nil)
                #endif
                case "list":
                    replyHandler(ownedPreviews.map(\.snapshot), nil)
                case "reset":
                    let owned = ownedPreviews
                    #if os(macOS)
                    owner = nil
                    #endif
                    for preview in owned {
                        previews.removeValue(forKey: preview.id)
                        preview.stop("The owning Clanky session closed.")
                    }
                    changed()
                    replyHandler(true, nil)
                case "start":
                    guard let owner else { throw NativePreviewFailure(message: "Sign in before starting a preview.") }
                    #if os(iOS)
                    guard !backgrounded else {
                        throw NativePreviewFailure(message: "Return to Clanky before starting a preview.")
                    }
                    #endif
                    guard ownedPreviews.count < 8,
                          let target = body["target"] as? [String: String], target.count == 2,
                          ["workspace", "server"].contains(target["kind"] ?? ""),
                          let reference = target["reference"], !reference.isEmpty, reference.utf8.count <= 16_384,
                          let number = body["port"] as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
                          number.doubleValue == Double(number.intValue), (1...65535).contains(number.intValue),
                          let initialPath = body["path"] as? String, Self.isValidPath(initialPath),
                          let upstreamProtocol = body["protocol"] as? String, ["http", "https"].contains(upstreamProtocol),
                          let rawURL = body["socketUrl"] as? String, let url = URLComponents(string: rawURL),
                          let host = url.host, url.user == nil, url.password == nil, url.fragment == nil,
                          url.scheme == "wss" || (url.scheme == "ws" && Self.loopbackHosts.contains(host)),
                          url.path.hasSuffix("/api/previews/bridge"), url.queryItems?.count == 1,
                          let ticket = url.queryItems?.first, ticket.name == "webapp_ticket",
                          let value = ticket.value, !value.isEmpty, value.utf8.count <= 1024,
                          owner.accepts(url), let socketURL = url.url else {
                        throw NativePreviewFailure(message: "Invalid preview options or local preview capacity reached.")
                    }
                    let remotePort = number.intValue
                    guard !Self.localProxies.allObjects.contains(where: {
                        $0.remotePort == remotePort && ($0.status == "starting" || $0.status == "active")
                    }) else {
                        throw NativePreviewFailure(message: "A local preview is already using remote port \(remotePort). Close it before starting another.")
                    }
                    #if os(macOS)
                    let onChange = Self.publishAppPreviews
                    #else
                    let onChange: @MainActor () -> Void = { [weak self] in self?.changed() }
                    #endif
                    let preview = NativePreviewProxy(
                        owner: owner, target: target, port: remotePort, path: initialPath,
                        upstreamProtocol: upstreamProtocol, socketURL: socketURL, origin: origin,
                        trust: trust, changed: onChange)
                    previews[preview.id] = preview
                    Self.localProxies.add(preview)
                    changed()
                    try await preview.start()
                    guard previews[preview.id] === preview else {
                        preview.stop("The owning Clanky session changed.")
                        throw NativePreviewFailure(message: "The owning Clanky session changed.")
                    }
                    replyHandler(preview.snapshot, nil)
                case "close", "open":
                    guard let owner, let id = body["id"] as? String, let preview = previews[id], preview.owner == owner else {
                        throw NativePreviewFailure(message: "This preview belongs to another session or is no longer available.")
                    }
                    if type == "close" {
                        previews.removeValue(forKey: id)
                        preview.stop("Preview closed from the app.")
                        changed()
                    } else {
                        guard preview.status == "active", let localURL = preview.localURL else {
                            throw NativePreviewFailure(message: "Start the interrupted preview again before opening it.")
                        }
                        let url: URL
                        if let requestedPath = body["path"] {
                            guard let path = requestedPath as? String, Self.isValidPath(path),
                                  let port = localURL.port,
                                  let destination = URL(string: "http://localhost:\(port)\(path)"),
                                  destination.host == "localhost", destination.port == port else {
                                throw NativePreviewFailure(message: "Invalid preview link path.")
                            }
                            url = destination
                        } else {
                            url = localURL
                        }
                        #if os(macOS)
                        guard NSWorkspace.shared.open(url) else {
                            throw NativePreviewFailure(message: "Unable to open the system browser.")
                        }
                        #else
                        guard var presenter = webView.window?.rootViewController else {
                            throw NativePreviewFailure(message: "The preview browser cannot be presented from this window.")
                        }
                        while let presented = presenter.presentedViewController { presenter = presented }
                        guard !presenter.isBeingDismissed, !(presenter is SFSafariViewController) else {
                            throw NativePreviewFailure(message: "Close the current browser before opening another preview.")
                        }
                        presenter.present(SFSafariViewController(url: url), animated: true)
                        #endif
                    }
                    replyHandler(true, nil)
                default:
                    throw NativePreviewFailure(message: "Unknown native preview operation.")
                }
            } catch {
                NSLog("Clanky native preview operation failed: %@", error.localizedDescription)
                replyHandler(nil, error.localizedDescription)
            }
        }
    }
}
