#if os(iOS)
import SwiftUI
import WebKit

struct NativeToolbarItem: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
    let systemImage: String?
    let imageURL: URL?
    let disabled: Bool
    let active: Bool
    let busy: Bool
    let destructive: Bool

    // The bridge prefixes page actions with their placement and suffixes them with their list index.
    var actionID: Substring {
        guard let start = id.firstIndex(of: ":"), let end = id.lastIndex(of: ":"), start < end else {
            return id[...]
        }
        return id[id.index(after: start)..<end]
    }
}

struct NativeToolbarSnapshot: Decodable, Equatable {
    enum Theme: String, Decodable { case system, light, dark }
    let version: Int
    let scope: String
    let theme: Theme
    let sidebar: [NativeToolbarItem]
    let primary: [NativeToolbarItem]
    let menu: [NativeToolbarItem]

    var groups: NativeToolbarGroups {
        let leadingIDs = ["sidebar:home", "sidebar:toggle", "sidebar:settings"]
        let global = leadingIDs.compactMap { id in sidebar.first { $0.id == id } }
            + sidebar.filter { !leadingIDs.contains($0.id) }
        let principal = primary.first ?? menu.first { $0.actionID == "trash-chat" }
        var seen = Set<Substring>()
        let contextual = ([principal].compactMap { $0 } + primary + menu).filter {
            seen.insert($0.actionID).inserted
        }
        return .init(global: global, contextual: contextual, principalID: principal?.id)
    }
}

struct NativeToolbarGroups {
    let global: [NativeToolbarItem]
    let contextual: [NativeToolbarItem]
    let principalID: String?

    static func entries(_ items: [NativeToolbarItem], scope: String) -> [(id: String, item: NativeToolbarItem)] {
        items.map { (id: scope + ":" + $0.id, item: $0) }
    }
}

struct NativeToolbarLayout: Encodable, Equatable {
    struct Insets: Encodable, Equatable {
        let top, right, bottom, left: CGFloat
    }
    struct Rect: Encodable, Equatable {
        let x, y, width, height: CGFloat
    }
    let width, height: CGFloat
    let safeArea: Insets
    let occlusions: [Rect]
}

@MainActor
final class NativeToolbar: NSObject, ObservableObject, WKScriptMessageHandlerWithReply {
    @Published private(set) var snapshot: NativeToolbarSnapshot?
    @Published private(set) var supported = false
    @Published private(set) var images: [URL: UIImage] = [:]
    private var generation = 0
    private weak var webView: WKWebView?
    private var onError: ((String) -> Void)?
    private var layout: NativeToolbarLayout?
    private let origin: URL

    init(origin: URL) {
        self.origin = origin
        super.init()
    }

    func install(in controller: WKUserContentController) {
        controller.addScriptMessageHandler(self, contentWorld: .page, name: "webappToolbar")
        controller.addUserScript(WKUserScript(source: """
        (() => {
          let handler;
          const listeners = new Set();
          window.webappNativeToolbar = {
            update: snapshot => window.webkit.messageHandlers.webappToolbar.postMessage(snapshot),
            getLayout: () => window.webkit.messageHandlers.webappToolbar.postMessage('layout'),
            subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener); },
            setActionHandler: value => {
              handler = value;
              return () => { if (handler === value) handler = undefined; };
            },
            activate: (scope, id) => {
              if (!handler) throw new Error('The web toolbar is not ready.');
              return handler(scope, id);
            },
            availabilityChanged: () => { for (const listener of listeners) listener(); }
          };
        })();
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func connect(to webView: WKWebView, onError: @escaping (String) -> Void) {
        self.webView = webView
        self.onError = onError
    }

    func clear() {
        generation += 1
        snapshot = nil
    }

    var canPresent: Bool {
        supported && snapshot.map { snapshot in
            (snapshot.sidebar + snapshot.primary + snapshot.menu).allSatisfy { item in
                item.imageURL.map { images[$0] != nil } ?? true
            }
        } == true
    }

    func setSupported(_ value: Bool) {
        guard supported != value else { return }
        supported = value
        notifyChange()
    }

    func setLayout(_ value: NativeToolbarLayout) {
        guard layout != value else { return }
        layout = value
        notifyChange()
    }

    private func notifyChange() {
        guard let webView, webView.url != nil, !webView.isLoading else { return }
        let onError = onError
        webView.callAsyncJavaScript(
            "window.webappNativeToolbar?.availabilityChanged()",
            arguments: [:], in: nil, in: .page
        ) { result in
            if case .failure(let error) = result {
                onError?("Unable to update the native presentation: \(error.localizedDescription)")
            }
        }
    }

    func userContentController(_ userContentController: WKUserContentController,
                               didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        let securityOrigin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              securityOrigin.protocol == origin.scheme,
              securityOrigin.host == origin.host,
              securityOrigin.port == origin.port,
              let path = message.frameInfo.request.url?.path,
              path == "/api" || path.hasPrefix("/api/") ||
                path == "/collaboration" || path.hasPrefix("/collaboration/") else {
            replyHandler(nil, "Native toolbar messages require the bundled client.")
            return
        }
        if message.body as? String == "layout" {
            do {
                let value: Any
                if let layout {
                    value = try JSONSerialization.jsonObject(with: JSONEncoder().encode(layout))
                } else {
                    value = NSNull()
                }
                replyHandler(value, nil)
            } catch {
                replyHandler(nil, "Unable to provide the native layout: \(error.localizedDescription)")
            }
            return
        }
        if message.body is NSNull {
            clear()
            replyHandler(false, nil)
            return
        }
        guard JSONSerialization.isValidJSONObject(message.body) else {
            replyHandler(nil, "Invalid native toolbar description.")
            return
        }
        do {
            let data = try JSONSerialization.data(withJSONObject: message.body)
            let next = try JSONDecoder().decode(NativeToolbarSnapshot.self, from: data)
            let items = next.sidebar + next.primary + next.menu
            guard next.version == 1, !next.scope.isEmpty,
                  items.allSatisfy({ !$0.id.isEmpty && !$0.label.isEmpty }),
                  Set(items.map(\.id)).count == items.count else {
                replyHandler(nil, "Invalid native toolbar description.")
                return
            }
            let imageURLs = Set(items.compactMap(\.imageURL))
            guard imageURLs.allSatisfy({
                $0.scheme == origin.scheme && $0.host == origin.host &&
                    $0.port == origin.port && $0.user == nil && $0.password == nil
            }) else {
                replyHandler(nil, "Native toolbar images require bundled asset URLs.")
                return
            }
            generation += 1
            let publication = generation
            Task {
                do {
                    var loaded = images
                    if supported {
                        for url in imageURLs where loaded[url] == nil {
                            let (data, response) = try await URLSession.shared.data(for: URLRequest(url: url, timeoutInterval: 5))
                            guard (response as? HTTPURLResponse)?.statusCode == 200,
                                  let image = UIImage(data: data) else {
                                throw NSError(domain: "Clanky.NativeToolbar", code: 1, userInfo: [
                                    NSLocalizedDescriptionKey: "Unable to load the bundled toolbar image."
                                ])
                            }
                            loaded[url] = image
                        }
                    }
                    guard generation == publication else {
                        replyHandler(false, nil)
                        return
                    }
                    if loaded.count != images.count { images = loaded }
                    if snapshot != next { snapshot = next }
                    replyHandler(supported, nil)
                } catch {
                    if generation == publication { clear() }
                    replyHandler(nil, error.localizedDescription)
                }
            }
        } catch {
            replyHandler(nil, "Invalid native toolbar description: \(error.localizedDescription)")
        }
    }

    func item(_ id: String, scope: String) -> NativeToolbarItem? {
        guard supported, let snapshot, snapshot.scope == scope,
              let item = (snapshot.sidebar + snapshot.primary + snapshot.menu).first(where: { $0.id == id }) else {
            return nil
        }
        return item
    }

    func activate(_ id: String, scope: String) {
        guard let item = item(id, scope: scope), !item.disabled, !item.busy, let webView else {
            onError?("This toolbar action is no longer available.")
            return
        }
        let onError = onError
        webView.callAsyncJavaScript(
            "return window.webappNativeToolbar.activate(scope, id)",
            arguments: ["scope": scope, "id": item.id], in: nil, in: .page
        ) { result in
            if case .failure(let error) = result {
                onError?("Unable to run the toolbar action: \(error.localizedDescription)")
            }
        }
    }
}

@available(iOS 27.1, *)
struct NativeToolbarContent: View {
    @ObservedObject var browser: BrowserModel
    @ObservedObject var toolbar: NativeToolbar
    @State private var preview: NativeToolbarPreview?
    @State private var bubble: NativeToolbarBubble?
    @State private var isArmed = false

    private var colorScheme: ColorScheme? {
        switch toolbar.snapshot?.theme {
        case .dark: .dark
        case .light: .light
        default: nil
        }
    }

    var body: some View {
        NavigationStack {
            WebView(browser: browser)
                .ignoresSafeArea()
                .background(NativeToolbarPressMonitor(toolbar: toolbar, bubble: bubble,
                                                      preview: $preview, isArmed: $isArmed))
                .overlay {
                    if let preview, toolbar.canPresent,
                       let item = toolbar.item(preview.id, scope: preview.scope), !item.disabled, !item.busy {
                        GeometryReader { geometry in
                            let frame = geometry.frame(in: .global)
                            let width = min(160, frame.width / 2)
                            let placeLeft = preview.anchor.midX > frame.midX
                            let x = placeLeft ? preview.anchor.minX - width / 2 - 8
                                : preview.anchor.maxX + width / 2 + 8
                            VStack(spacing: 6) {
                                if let url = item.imageURL, let image = toolbar.images[url] {
                                    Image(uiImage: image)
                                        .resizable()
                                        .scaledToFit()
                                        .frame(width: 30, height: 30)
                                } else if let symbol = item.systemImage {
                                    Image(systemName: symbol)
                                        .font(.title2)
                                }
                                Text(item.displayLabel)
                                    .font(.callout.weight(.semibold))
                                    .multilineTextAlignment(.center)
                            }
                            .padding(.horizontal, 16)
                            .padding(.vertical, 12)
                            .glassEffect(isArmed ? .regular.tint(.accentColor.opacity(0.35)) : .regular, in: .capsule)
                            .onGeometryChange(for: NativeToolbarBubble.self) { geometry in
                                .init(target: preview, frame: geometry.frame(in: .global))
                            } action: {
                                bubble = $0
                            }
                            .frame(width: width, alignment: placeLeft ? .trailing : .leading)
                            .position(x: min(max(x - frame.minX, width / 2), frame.width - width / 2),
                                      y: min(max(preview.anchor.midY - frame.minY, 48), frame.height - 48))
                        }
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                    }
                }
                .toolbar {
                    if toolbar.canPresent, let snapshot = toolbar.snapshot {
                        let groups = snapshot.groups
                        ForEach(NativeToolbarGroups.entries(groups.global, scope: snapshot.scope), id: \.id) { entry in
                            control(entry.item, scope: snapshot.scope, priority: globalPriority(entry.item))
                        }
                        if !groups.global.isEmpty && !groups.contextual.isEmpty {
                            ToolbarSpacer(.fixed, placement: .topBarTrailing)
                        }
                        ForEach(NativeToolbarGroups.entries(groups.contextual, scope: snapshot.scope), id: \.id) { entry in
                            control(entry.item, scope: snapshot.scope,
                                    priority: entry.item.id == groups.principalID ? .high : .automatic)
                        }
                    }
                }
                .navigationBarTitleDisplayMode(.inline)
                .toolbarVisibility(toolbar.canPresent ? .automatic : .hidden, for: .navigationBar)
                .toolbarBackground(.hidden, for: .navigationBar)
        }
        .preferredColorScheme(colorScheme)
    }

    private func globalPriority(_ item: NativeToolbarItem) -> ToolbarItemVisibilityPriority {
        switch item.id {
        case "sidebar:home", "sidebar:toggle": .init(higherThan: .high)
        case "sidebar:settings": .init(lowerThan: .high)
        default: .low
        }
    }

    private func control(_ item: NativeToolbarItem, scope: String, priority: ToolbarItemVisibilityPriority) -> some ToolbarContent {
        ToolbarItem(id: scope + ":" + item.id, placement: .topBarTrailing) {
            NativeToolbarButton(toolbar: toolbar, id: item.id, scope: scope)
        }
        .visibilityPriority(priority)
    }
}

private struct NativeToolbarPreview: Equatable {
    let id: String
    let scope: String
    let anchor: CGRect

    static func identifierPrefix(for scope: String) -> String { "clanky.toolbar." + scope + ":" }
}

private struct NativeToolbarBubble: Equatable {
    let target: NativeToolbarPreview
    let frame: CGRect

    func contains(_ point: CGPoint, for target: NativeToolbarPreview) -> Bool {
        self.target == target && Capsule().path(in: frame).contains(point)
    }
}

@available(iOS 27.1, *)
private struct NativeToolbarPressMonitor: UIViewRepresentable {
    let toolbar: NativeToolbar
    let bubble: NativeToolbarBubble?
    @Binding var preview: NativeToolbarPreview?
    @Binding var isArmed: Bool

    func makeUIView(context: Context) -> Monitor { Monitor() }

    func updateUIView(_ view: Monitor, context: Context) {
        view.toolbar = toolbar
        view.bubble = bubble
        view.onChange = { target, armed in
            preview = target
            isArmed = armed
        }
    }

    final class Monitor: UIView, UIGestureRecognizerDelegate {
        weak var toolbar: NativeToolbar?
        var bubble: NativeToolbarBubble?
        var onChange: ((NativeToolbarPreview?, Bool) -> Void)?
        private var candidate: NativeToolbarPreview?
        private var isArmed = false
        private lazy var hold = UILongPressGestureRecognizer(target: self, action: #selector(held))

        override func didMoveToWindow() {
            super.didMoveToWindow()
            hold.view?.removeGestureRecognizer(hold)
            hold.delegate = self
            hold.minimumPressDuration = 0.4
            window?.addGestureRecognizer(hold)
        }

        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
            guard !UILargeContentViewerInteraction.isEnabled else { return false }
            candidate = target(at: touch.view)
            return candidate != nil
        }

        private func target(at view: UIView?) -> NativeToolbarPreview? {
            guard let toolbar, toolbar.canPresent, let scope = toolbar.snapshot?.scope,
                  let window else { return nil }
            let prefix = NativeToolbarPreview.identifierPrefix(for: scope)
            var view = view
            while let current = view {
                if current is UIControl, let identifier = current.accessibilityIdentifier, identifier.hasPrefix(prefix) {
                    let id = String(identifier.dropFirst(prefix.count))
                    guard let item = toolbar.item(id, scope: scope), !item.disabled, !item.busy else { return nil }
                    return .init(id: id, scope: scope, anchor: current.convert(current.bounds, to: window))
                }
                view = current.superview
            }
            return nil
        }

        private func updateSelection(_ target: NativeToolbarPreview?, armed: Bool = false) {
            candidate = target
            isArmed = armed
            onChange?(target, armed)
        }

        @objc private func held() {
            switch hold.state {
            case .began:
                updateSelection(candidate)
            case .changed:
                guard let window, let candidate else { return }
                guard let toolbar, toolbar.canPresent,
                      let item = toolbar.item(candidate.id, scope: candidate.scope), !item.disabled, !item.busy else {
                    updateSelection(nil)
                    return
                }
                let point = hold.location(in: window)
                if bubble?.contains(point, for: candidate) == true {
                    if !isArmed { updateSelection(candidate, armed: true) }
                } else if let next = target(at: window.hitTest(point, with: nil)), next != candidate {
                    updateSelection(next)
                } else if isArmed {
                    updateSelection(candidate)
                }
            case .ended:
                let selected: NativeToolbarPreview? = if isArmed, let candidate, let window,
                    bubble?.contains(hold.location(in: window), for: candidate) == true {
                    candidate
                } else {
                    nil
                }
                updateSelection(nil)
                if let selected, let toolbar, toolbar.canPresent,
                   let item = toolbar.item(selected.id, scope: selected.scope), !item.disabled, !item.busy {
                    toolbar.activate(item.id, scope: selected.scope)
                }
            case .cancelled, .failed:
                updateSelection(nil)
            default: break
            }
        }
    }
}

private extension NativeToolbarItem {
    var displayLabel: String {
        switch id {
        case "sidebar:home": "Home"
        case "sidebar:settings": "Clanky Settings"
        default: label
        }
    }
}

@available(iOS 27.1, *)
private struct NativeToolbarButton: View {
    @ObservedObject var toolbar: NativeToolbar
    let id: String
    let scope: String

    var body: some View {
        if let item = toolbar.item(id, scope: scope) {
            let label = item.displayLabel
            Button {
                toolbar.activate(id, scope: scope)
            } label: {
                if item.busy {
                    Label(label, systemImage: "hourglass")
                } else if let url = item.imageURL, let image = toolbar.images[url] {
                    Image(uiImage: image)
                        .renderingMode(.original)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 28, height: 28)
                } else if let symbol = item.systemImage {
                    Label(label, systemImage: symbol)
                } else {
                    Text(label)
                }
            }
            .accessibilityLabel(label)
            .accessibilityIdentifier(NativeToolbarPreview.identifierPrefix(for: scope) + id)
            .accessibilityValue(item.busy ? "In progress" : "")
            .help(label)
            .disabled(item.disabled || item.busy)
            .tint(item.active && item.imageURL == nil ? .accentColor : .primary)
        }
    }
}
#endif
