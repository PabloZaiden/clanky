import AVFAudio
import AVFoundation
import SwiftUI
import WebKit
#if os(macOS)
import AppKit
#else
import ObjectiveC
import UIKit
#endif

struct PopupContent: View {
    let webView: WKWebView
    @Environment(\.dismiss) private var dismiss

    var body: some View {
        NavigationStack {
            PopupWebView(webView: webView)
                .ignoresSafeArea()
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) {
                        Button("Close") { dismiss() }
                    }
                }
        }
        #if os(macOS)
        .frame(minWidth: 600, minHeight: 400)
        #endif
    }
}

#if os(macOS)
private struct PopupWebView: NSViewRepresentable {
    let webView: WKWebView
    func makeNSView(context: Context) -> WKWebView { webView }
    func updateNSView(_ view: WKWebView, context: Context) {}
    static func dismantleNSView(_ view: WKWebView, coordinator: ()) {
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
    }
}
#else
private struct PopupWebView: UIViewRepresentable {
    let webView: WKWebView
    func makeUIView(context: Context) -> WKWebView { webView }
    func updateUIView(_ view: WKWebView, context: Context) {}
    static func dismantleUIView(_ view: WKWebView, coordinator: ()) {
        view.stopLoading()
        view.navigationDelegate = nil
        view.uiDelegate = nil
    }
}
#endif

#if os(macOS)
struct WebView: NSViewRepresentable {
    @ObservedObject var browser: BrowserModel
    func makeCoordinator() -> BrowserDelegate { BrowserDelegate(browser: browser) }
    func makeNSView(context: Context) -> WKWebView { context.coordinator.attach() }
    func updateNSView(_ view: WKWebView, context: Context) {}
    static func dismantleNSView(_ view: WKWebView, coordinator: BrowserDelegate) { coordinator.stop() }
}
#else
@MainActor
enum WebKeyboardAccessory {
    static func hideFormAccessoryBar() { _ = install }

    private static let install: Void = {
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        let selector = #selector(getter: UIResponder.inputAccessoryView)
        guard let contentView = NSClassFromString("WKContentView"),
              let method = class_getInstanceMethod(contentView, selector),
              let types = method_getTypeEncoding(method) else {
            NSLog("Clanky could not hide the keyboard form accessory bar: WebKit's content view is unavailable.")
            return
        }
        let getter: @convention(block) (AnyObject) -> UIView? = { _ in nil }
        // WebKit exposes no public switch; replace only its content-view getter,
        // even if a future version inherits that method from a UIKit superclass.
        class_replaceMethod(contentView, selector, imp_implementationWithBlock(getter), types)
    }()
}

struct WebView: UIViewRepresentable {
    @ObservedObject var browser: BrowserModel
    func makeCoordinator() -> BrowserDelegate { BrowserDelegate(browser: browser) }
    func makeUIView(context: Context) -> WebContentView {
        let webView = context.coordinator.attach()
        let contentView = WebContentView(
            webView: webView,
            toolbar: browser.nativeToolbar,
            onScrollToTop: { [weak browser] in
                browser?.requestScrollToTop()
            }
        )
        context.coordinator.bindContentView(contentView)
        return contentView
    }
    func updateUIView(_ view: WebContentView, context: Context) {}
    static func dismantleUIView(_ view: WebContentView, coordinator: BrowserDelegate) { coordinator.stop() }
}

final class WebContentView: UIView, UIScrollViewDelegate {
    private var backgroundObservation: NSKeyValueObservation?
    private let webView: WKWebView
    private let toolbar: NativeToolbar
    private let scrollToTopProxy = UIScrollView()
    private let onScrollToTop: () -> Void
    private var hasHinge = false
    private var awaitingPagePaint: Bool

    init(webView: WKWebView, toolbar: NativeToolbar, onScrollToTop: @escaping () -> Void) {
        self.webView = webView
        self.toolbar = toolbar
        self.onScrollToTop = onScrollToTop
        let alreadyLoaded = webView.url != nil && !webView.isLoading
        self.awaitingPagePaint = !alreadyLoaded
        super.init(frame: .zero)
        // Match the native launch/loading surface until the loaded document paints its own theme.
        backgroundColor = .systemBackground
        // Receive the system status-bar scroll-to-top gesture behind the WebView using public UIKit APIs.
        scrollToTopProxy.backgroundColor = .clear
        scrollToTopProxy.showsVerticalScrollIndicator = false
        scrollToTopProxy.showsHorizontalScrollIndicator = false
        scrollToTopProxy.bounces = false
        scrollToTopProxy.contentInsetAdjustmentBehavior = .never
        scrollToTopProxy.scrollsToTop = true
        scrollToTopProxy.isAccessibilityElement = false
        scrollToTopProxy.accessibilityElementsHidden = true
        scrollToTopProxy.delegate = self
        addSubview(scrollToTopProxy)
        scrollToTopProxy.translatesAutoresizingMaskIntoConstraints = false
        webView.alpha = alreadyLoaded ? 1 : 0
        addSubview(webView)
        webView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            scrollToTopProxy.topAnchor.constraint(equalTo: topAnchor),
            scrollToTopProxy.bottomAnchor.constraint(equalTo: bottomAnchor),
            scrollToTopProxy.leadingAnchor.constraint(equalTo: leadingAnchor),
            scrollToTopProxy.trailingAnchor.constraint(equalTo: trailingAnchor),
            webView.topAnchor.constraint(equalTo: topAnchor),
            webView.bottomAnchor.constraint(equalTo: bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: trailingAnchor),
        ])
        backgroundObservation = webView.observe(\.underPageBackgroundColor, options: [.initial, .new]) { [weak self] view, _ in
            guard let self, !self.awaitingPagePaint else { return }
            self.applyUnderPageBackgroundColor(view.underPageBackgroundColor)
        }
        if #available(iOS 27.1, *) {
            addInteraction(UIHingeInteraction { [weak self] _, update in
                let hasHinge = update.hinge != nil
                guard let self, self.hasHinge != hasHinge else { return }
                self.hasHinge = hasHinge
                self.setNeedsLayout()
            })
        }
    }

    func setAwaitingPagePaint(_ waiting: Bool) {
        guard awaitingPagePaint != waiting else { return }
        awaitingPagePaint = waiting
        if waiting {
            webView.alpha = 0
        } else {
            applyUnderPageBackgroundColor(webView.underPageBackgroundColor)
            webView.alpha = 1
        }
    }

    private func applyUnderPageBackgroundColor(_ color: UIColor?) {
        backgroundColor = color ?? .systemBackground
        DispatchQueue.main.async { [weak self] in self?.toolbar.setBackgroundColor(color ?? .clear) }
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if bounds.width > 0, bounds.height > 0 {
            let targetSize = CGSize(width: bounds.width, height: bounds.height + 1)
            if scrollToTopProxy.contentSize != targetSize {
                scrollToTopProxy.contentSize = targetSize
            }
            let targetOffset = CGPoint(x: 0, y: 1)
            if scrollToTopProxy.contentOffset != targetOffset {
                scrollToTopProxy.contentOffset = targetOffset
            }
        }
        if #available(iOS 27.1, *), window != nil, !bounds.isEmpty {
            let traits = traitCollection
            let hasExpandedDisplay = hasHinge && traits.horizontalSizeClass == .regular && traits.verticalSizeClass == .regular
            let placement: NativeToolbar.Placement = if traits.verticalBarEdge != .unspecified {
                .side
            } else if hasExpandedDisplay {
                .top
            } else {
                .unavailable
            }
            let insets = safeAreaInsets
            let layout = NativeToolbarLayout(
                width: bounds.width, height: bounds.height,
                safeArea: .init(top: insets.top, right: insets.right, bottom: insets.bottom, left: insets.left),
                occlusions: reservedRegions(kind: .occlusion).map {
                    .init(x: $0.frame.minX, y: $0.frame.minY, width: $0.frame.width, height: $0.frame.height)
                }
            )
            DispatchQueue.main.async { [weak toolbar] in
                toolbar?.setPlacement(placement)
                toolbar?.setLayout(layout)
            }
        }
    }

    override func safeAreaInsetsDidChange() {
        super.safeAreaInsetsDidChange()
        setNeedsLayout()
    }

    func scrollViewShouldScrollToTop(_ scrollView: UIScrollView) -> Bool {
        guard scrollView === scrollToTopProxy else { return false }
        onScrollToTop()
        return false
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("init(coder:) is unavailable") }
}
#endif

extension WKScriptMessage {
    @MainActor
    func isFromAPIPage(in view: WKWebView, origin: URL) -> Bool {
        let caller = frameInfo.securityOrigin
        guard webView === view, frameInfo.isMainFrame,
              caller.protocol == origin.scheme, caller.host == origin.host, caller.port == origin.port,
              let path = frameInfo.request.url?.path else { return false }
        return path == "/api" || path.hasPrefix("/api/") ||
            path == "/local" || path.hasPrefix("/local/")
    }
}

@MainActor
final class BrowserDelegate: NSObject, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate, WKScriptMessageHandlerWithReply {
    private let browser: BrowserModel
    private let webView: WKWebView
    private var downloads: [ObjectIdentifier: WKDownload] = [:]
    private var requestedNames: [ObjectIdentifier: String] = [:]
    private struct Transfer {
        let directory: URL
        let file: URL
        let destination: URL?
    }
    private var transfers: [ObjectIdentifier: Transfer] = [:]
    private var stopped = false
    private var navigationGeneration: UInt64 = 0
    #if os(iOS)
    private var microphoneCaptureObservation: NSKeyValueObservation?
    private weak var contentView: WebContentView?
    #endif

    init(browser: BrowserModel) {
        self.browser = browser
        webView = browser.webView
    }

    #if os(iOS)
    func bindContentView(_ contentView: WebContentView) {
        self.contentView = contentView
    }
    #endif

    private func setAwaitingPagePaint(_ waiting: Bool) {
        #if os(iOS)
        contentView?.setAwaitingPagePaint(waiting)
        #else
        webView.alphaValue = waiting ? 0 : 1
        #endif
    }

    private func waitForThemedPaint(in webView: WKWebView, generation: UInt64) {
        // Reveal only after stylesheets load and at least one styled frame has painted
        // (two rAF ticks: first before paint, second after paint), without waiting on
        // slow subresources like eager images that can delay didFinish.
        let script = """
        await new Promise((resolve) => {
          const afterPaint = () => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)));
          const waitForStyles = () => {
            const pending = Array.from(document.querySelectorAll('link[rel="stylesheet"]'))
              .filter((el) => !el.disabled && !el.sheet);
            if (pending.length === 0) {
              afterPaint();
              return;
            }
            let remaining = pending.length;
            const done = () => {
              if (--remaining === 0) afterPaint();
            };
            for (const el of pending) {
              el.addEventListener('load', done, { once: true });
              el.addEventListener('error', done, { once: true });
            }
          };
          if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', waitForStyles, { once: true });
          } else {
            waitForStyles();
          }
        });
        """
        webView.callAsyncJavaScript(script, arguments: [:], in: nil, in: .defaultClient) { [weak self] result in
            Task { @MainActor [weak self] in
                guard let self, !self.stopped, self.navigationGeneration == generation else { return }
                if case .success = result {
                    self.setAwaitingPagePaint(false)
                }
            }
        }
    }

    func attach() -> WKWebView {
        stopped = false
        webView.navigationDelegate = self
        webView.uiDelegate = self
        #if os(macOS)
        let alreadyLoaded = webView.url != nil && !webView.isLoading
        webView.alphaValue = alreadyLoaded ? 1 : 0
        #endif
        webView.configuration.userContentController.addScriptMessageHandler(
            self, contentWorld: .page, name: "clankyDownloads")
        #if os(iOS)
        microphoneCaptureObservation?.invalidate()
        microphoneCaptureObservation = webView.observe(\.microphoneCaptureState, options: [.initial, .new]) { [weak self] _, _ in
            Task { @MainActor [weak self] in
                guard let self, !self.stopped else { return }
                self.browser.setMicrophoneCapture(self.webView.microphoneCaptureState != .none)
            }
        }
        #endif
        Task { @MainActor [weak self] in
            guard let self, !self.stopped else { return }
            self.browser.loadIfNeeded()
        }
        return webView
    }

    func stop() {
        stopped = true
        #if os(iOS)
        contentView = nil
        microphoneCaptureObservation?.invalidate()
        microphoneCaptureObservation = nil
        browser.setMicrophoneCapture(false)
        #endif
        browser.previews.documentClosed("The owning Clanky window closed.")
        webView.stopLoading()
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "clankyDownloads", contentWorld: .page)
        #if os(iOS)
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: "webappToolbar", contentWorld: .page)
        browser.nativeToolbar.clear()
        #elseif os(macOS)
        browser.nativeLiveVoiceMedia.stopAllSync()
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: NativeContextMenu.handlerName, contentWorld: .page)
        webView.configuration.userContentController.removeScriptMessageHandler(
            forName: NativeLiveVoiceMedia.handlerName, contentWorld: .page)
        #endif
        browser.closePopup()
        for (id, download) in downloads {
            let directory = transfers[id]?.directory
            download.cancel { _ in
                if let directory { self.removeTemporaryDirectory(directory) }
            }
        }
        downloads.removeAll()
        requestedNames.removeAll()
        transfers.removeAll()
    }

    func webView(_ webView: WKWebView, didReceive challenge: URLAuthenticationChallenge,
                 completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        guard !stopped else {
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        if let decision = browser.controllerTrustDecision(challenge) {
            completionHandler(decision.0, decision.1)
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }

    func webView(_ webView: WKWebView, requestMediaCapturePermissionFor origin: WKSecurityOrigin,
                 initiatedByFrame frame: WKFrameInfo, type: WKMediaCaptureType,
                 decisionHandler: @escaping @MainActor @Sendable (WKPermissionDecision) -> Void) {
        let supportedType = type == .microphone || type == .camera || type == .cameraAndMicrophone
        guard !stopped, webView === self.webView,
              frame.isMainFrame, frame.webView === webView, supportedType,
              origin.protocol == browser.origin.scheme, origin.host == browser.origin.host,
              origin.port == browser.origin.port,
              frame.securityOrigin.protocol == origin.protocol,
              frame.securityOrigin.host == origin.host,
              frame.securityOrigin.port == origin.port else {
            decisionHandler(.deny)
            return
        }
        Task { @MainActor [weak self] in
            var allowed = true
            if type == .microphone || type == .cameraAndMicrophone {
                allowed = await AVAudioApplication.requestRecordPermission()
            }
            if allowed && (type == .camera || type == .cameraAndMicrophone) {
                allowed = await AVCaptureDevice.requestAccess(for: .video)
            }
            guard allowed, let self, !self.stopped,
                  webView === self.browser.webView, webView.uiDelegate === self else {
                decisionHandler(.deny)
                return
            }
            decisionHandler(.grant)
        }
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard !stopped, message.isFromAPIPage(in: browser.webView, origin: browser.origin),
              let body = message.body as? [String: Any],
              let value = body["url"] as? String, let url = URL(string: value),
              let host = url.host, url.user == nil, url.password == nil, url.fragment == nil,
              url.scheme == "https" || (url.scheme == "http" &&
                ["localhost", "127.0.0.1", "::1", "[::1]"].contains(host)),
              let name = body["suggestedName"] as? String, !name.isEmpty, name.utf8.count <= 1024 else {
            replyHandler(nil, "Invalid native download request.")
            return
        }
        browser.webView.startDownload(using: URLRequest(url: url)) { [weak self] download in
            guard let self, !self.stopped else {
                download.cancel { _ in }
                replyHandler(nil, "The native download was closed.")
                return
            }
            self.manage(download, suggestedName: name)
            replyHandler(nil, nil)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard !stopped else {
            decisionHandler(.cancel)
            return
        }
        if action.shouldPerformDownload {
            decisionHandler(.download)
            return
        }
        guard let url = action.request.url else {
            decisionHandler(.cancel)
            return
        }
        if url.absoluteString == "about:blank" || action.targetFrame?.isMainFrame == false {
            decisionHandler(.allow)
        } else if url.scheme == browser.origin.scheme,
                  url.host == browser.origin.host,
                  url.port == browser.origin.port {
            decisionHandler(.allow)
        } else {
            decisionHandler(.cancel)
            openExternal(url, from: webView)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse,
                 decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void) {
        guard !stopped else {
            decisionHandler(.cancel)
            return
        }
        let disposition = (response.response as? HTTPURLResponse)?.value(forHTTPHeaderField: "Content-Disposition")
        decisionHandler(!response.canShowMIMEType || disposition?.lowercased().hasPrefix("attachment") == true
                        ? .download : .allow)
    }

    func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration,
                 for action: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
        guard !stopped, action.targetFrame == nil else { return nil }
        if let url = action.request.url, url.absoluteString != "about:blank" {
            openExternal(url)
            return nil
        }
        guard browser.popup == nil else {
            browser.error = "Close the open popup before opening another."
            return nil
        }
        // Content popups remain visible; authorization navigation still leaves for the system browser.
        let popup = WKWebView(frame: .zero, configuration: configuration)
        popup.navigationDelegate = self
        popup.uiDelegate = self
        browser.popup = BrowserPopup(webView: popup)
        return popup
    }

    func webViewDidClose(_ webView: WKWebView) {
        if browser.popup?.webView === webView { browser.popup = nil }
        webView.navigationDelegate = nil
        webView.uiDelegate = nil
    }

    private func openExternal(_ url: URL, from webView: WKWebView? = nil) {
        guard ["http", "https", "mailto", "tel"].contains(url.scheme?.lowercased() ?? "") else {
            browser.error = "This link cannot be opened by Clanky."
            return
        }
        #if os(macOS)
        if !NSWorkspace.shared.open(url) { browser.error = "Unable to open the system browser." }
        #else
        UIApplication.shared.open(url, options: [:]) { opened in
            if !opened { self.browser.error = "Unable to open the system browser." }
        }
        #endif
        if let webView, webView !== browser.webView { webViewDidClose(webView) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        reportNavigationError(error, in: webView)
        if !stopped, webView === browser.webView, !webView.isLoading {
            setAwaitingPagePaint(false)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        reportNavigationError(error, in: webView)
        if !stopped, webView === browser.webView, !webView.isLoading {
            setAwaitingPagePaint(false)
        }
    }

    private func reportNavigationError(_ error: Error, in webView: WKWebView) {
        guard !stopped, (error as NSError).code != NSURLErrorCancelled else { return }
        let message = "Unable to load the page: \(error.localizedDescription)"
        if webView === browser.webView {
            browser.navigationFailed(error)
        } else {
            browser.error = message
        }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        guard !stopped else { return }
        if webView === browser.webView {
            navigationGeneration &+= 1
            setAwaitingPagePaint(true)
            browser.contentProcessTerminated()
        } else if browser.popup?.webView === webView {
            webViewDidClose(webView)
            browser.error = "The popup stopped responding. Open it again to retry."
        }
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        guard !stopped, webView === browser.webView else { return }
        browser.previews.documentClosed("The owning Clanky document navigated.")
        #if os(iOS)
        browser.nativeToolbar.clear()
        #elseif os(macOS)
        browser.nativeLiveVoiceMedia.stopAllSync()
        #endif
    }

    func webView(_ webView: WKWebView, didCommit navigation: WKNavigation!) {
        guard !stopped, webView === browser.webView else { return }
        #if os(iOS)
        webView.scrollView.scrollsToTop = false
        #endif
        navigationGeneration &+= 1
        let generation = navigationGeneration
        setAwaitingPagePaint(true)
        if let url = webView.url {
            browser.rememberConnection(url)
        }
        waitForThemedPaint(in: webView, generation: generation)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !stopped, webView === browser.webView else { return }
        setAwaitingPagePaint(false)
        browser.navigationFinished()
    }

    #if os(macOS)
    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters,
                 initiatedByFrame frame: WKFrameInfo, completionHandler: @escaping ([URL]?) -> Void) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.begin { result in completionHandler(result == .OK ? panel.urls : nil) }
    }
    #endif

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        manage(download)
    }

    func webView(_ webView: WKWebView, navigationResponse: WKNavigationResponse, didBecome download: WKDownload) {
        manage(download)
    }

    private func manage(_ download: WKDownload, suggestedName: String? = nil) {
        guard !stopped else {
            download.cancel { _ in }
            return
        }
        let id = ObjectIdentifier(download)
        downloads[id] = download
        requestedNames[id] = suggestedName
        download.delegate = self
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse,
                  suggestedFilename: String, completionHandler: @escaping (URL?) -> Void) {
        let id = ObjectIdentifier(download)
        let name = ((requestedNames.removeValue(forKey: id) ?? suggestedFilename) as NSString).lastPathComponent
        #if os(macOS)
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.begin { result in
            guard result == .OK, let destination = panel.url else {
                self.downloads.removeValue(forKey: id)
                completionHandler(nil)
                return
            }
            self.prepare(download, name: name, destination: destination, completionHandler: completionHandler)
        }
        #else
        prepare(download, name: name, destination: nil, completionHandler: completionHandler)
        #endif
    }

    private func prepare(_ download: WKDownload, name: String, destination: URL?,
                         completionHandler: @escaping (URL?) -> Void) {
        guard !stopped else {
            completionHandler(nil)
            return
        }
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("clanky-\(UUID().uuidString)")
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false)
            let file = directory.appendingPathComponent(name.isEmpty || name == "." || name == ".." ? "download" : name)
            transfers[ObjectIdentifier(download)] = Transfer(
                directory: directory, file: file, destination: destination)
            completionHandler(file)
        } catch {
            browser.error = "Unable to prepare the download: \(error.localizedDescription)"
            completionHandler(nil)
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        guard let transfer = transfers.removeValue(forKey: ObjectIdentifier(download)) else { return }
        #if os(macOS)
        defer { removeTemporaryDirectory(transfer.directory) }
        do {
            guard let destination = transfer.destination else { throw CocoaError(.fileNoSuchFile) }
            if FileManager.default.fileExists(atPath: destination.path) {
                _ = try FileManager.default.replaceItemAt(destination, withItemAt: transfer.file)
            } else {
                try FileManager.default.moveItem(at: transfer.file, to: destination)
            }
        } catch {
            browser.error = "Unable to save the download: \(error.localizedDescription)"
        }
        #else
        guard let presenter = browser.webView.window?.rootViewController else {
            browser.error = "Unable to open the export sheet."
            removeTemporaryDirectory(transfer.directory)
            return
        }
        var top = presenter
        while let presented = top.presentedViewController { top = presented }
        let share = UIActivityViewController(activityItems: [transfer.file], applicationActivities: nil)
        share.popoverPresentationController?.sourceView = browser.webView
        share.popoverPresentationController?.sourceRect = CGRect(
            x: browser.webView.bounds.midX, y: browser.webView.bounds.midY, width: 1, height: 1)
        share.completionWithItemsHandler = { _, _, _, error in
            if let error { self.browser.error = "Export failed: \(error.localizedDescription)" }
            self.removeTemporaryDirectory(transfer.directory)
        }
        top.present(share, animated: true)
        #endif
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        downloads.removeValue(forKey: ObjectIdentifier(download))
        requestedNames.removeValue(forKey: ObjectIdentifier(download))
        if let transfer = transfers.removeValue(forKey: ObjectIdentifier(download)) {
            removeTemporaryDirectory(transfer.directory)
        }
        if !stopped && (error as NSError).code != NSURLErrorCancelled {
            browser.error = "Download failed: \(error.localizedDescription)"
        }
    }

    private func removeTemporaryDirectory(_ directory: URL) {
        do {
            try FileManager.default.removeItem(at: directory)
        } catch {
            NSLog("Clanky could not remove temporary download: %@", error.localizedDescription)
        }
    }
}
