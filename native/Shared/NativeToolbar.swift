#if os(iOS)
import SwiftUI
import WebKit

struct NativeToolbarItem: Decodable, Equatable, Identifiable {
    let id: String
    let label: String
    let systemImage: String?
    let imageURL: URL?
    let templateImageURL: URL?
    let group: String?
    let groupLabel: String?
    let quick: Bool?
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

struct NativeToolbarMenuSection: Equatable, Identifiable {
    let id: String
    let label: String?
    let items: [NativeToolbarItem]
}

struct NativeToolbarSnapshot: Decodable, Equatable {
    enum Theme: String, Decodable { case system, light, dark }
    let version: Int
    let scope: String
    let theme: Theme
    let accent: String?
    let sidebar: [NativeToolbarItem]
    let primary: [NativeToolbarItem]
    let menu: [NativeToolbarItem]

    var symbolTint: Color {
        guard let accent, accent.hasPrefix("#") else { return .accentColor }
        var hex = String(accent.dropFirst())
        if hex.count == 3 || hex.count == 4 {
            hex = hex.map { "\($0)\($0)" }.joined()
        }
        if hex.count == 6 { hex += "ff" }
        guard hex.count == 8, let rgba = UInt32(hex, radix: 16), rgba & 255 != 0 else { return .accentColor }
        return Color(.sRGB, red: Double(rgba >> 24) / 255, green: Double(rgba >> 16 & 255) / 255,
                     blue: Double(rgba >> 8 & 255) / 255, opacity: Double(rgba & 255) / 255)
    }

    var globalItems: [NativeToolbarItem] {
        let leadingIDs: [Substring] = [
            "sidebar:home", "sidebar:toggle", "sidebar:settings", "automatic-notifications", "quick-chat", "live-voice",
        ]
        return leadingIDs.flatMap { id in sidebar.filter { $0.actionID == id } }
            + sidebar.filter { !leadingIDs.contains($0.actionID) }
    }

    private var uniquePageItems: [NativeToolbarItem] {
        var seen = Set<Substring>()
        return (primary + menu).filter { seen.insert($0.actionID).inserted }
    }

    var quickPageItems: [NativeToolbarItem] {
        let candidates = uniquePageItems.filter { $0.quick == true }
        return candidates.count >= 2 ? candidates : []
    }

    var hasPageActions: Bool {
        !quickPageItems.isEmpty || !pageSections.isEmpty
    }

    var pageSections: [NativeToolbarMenuSection] {
        let quickIDs = Set(quickPageItems.map(\.actionID))
        let remaining = uniquePageItems.filter { !quickIDs.contains($0.actionID) }
        let nonDestructive = remaining.filter { !$0.destructive }
        let destructive = remaining.filter(\.destructive)

        var grouped: [(group: String?, label: String?, items: [NativeToolbarItem])] = []
        var sectionIndexByGroup: [String: Int] = [:]
        for item in nonDestructive {
            let trimmedGroup = item.group?.trimmingCharacters(in: .whitespacesAndNewlines)
            let group = trimmedGroup?.isEmpty == false ? trimmedGroup : nil
            let trimmedLabel = item.groupLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
            let label = trimmedLabel?.isEmpty == false ? trimmedLabel : nil
            if let group, let existingIndex = sectionIndexByGroup[group] {
                if grouped[existingIndex].label == nil, let label {
                    grouped[existingIndex].label = label
                }
                grouped[existingIndex].items.append(item)
            } else if group == nil, let last = grouped.last, last.group == nil {
                let lastIndex = grouped.count - 1
                if grouped[lastIndex].label == nil, let label {
                    grouped[lastIndex].label = label
                }
                grouped[lastIndex].items.append(item)
            } else {
                if let group {
                    sectionIndexByGroup[group] = grouped.count
                }
                grouped.append((group: group, label: label, items: [item]))
            }
        }
        if !destructive.isEmpty {
            grouped.append((group: nil, label: nil, items: destructive))
        }
        return grouped.enumerated().map { index, section in
            NativeToolbarMenuSection(id: "\(scope):section:\(index)", label: section.label, items: section.items)
        }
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
    enum Placement { case unavailable, side, top }

    private struct TemplateImageCacheKey: Hashable {
        let url: URL
        let pointSize: Int
        let scalePercent: Int
    }

    private enum TemplateLoadError: LocalizedError {
        case permanent(String)
        case transient(String)

        var errorDescription: String? {
            switch self {
            case .permanent(let message), .transient(let message):
                return message
            }
        }
    }

    nonisolated private static let pngSignature: [UInt8] = [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]
    nonisolated private static let maxTemplatePNGBytes = 256 * 1024
    nonisolated private static let minTemplatePNGPixels = 84
    nonisolated private static let maxTemplatePNGPixels = 512
    private static let maxOptionalTemplateAttempts = 2

    @Published private(set) var snapshot: NativeToolbarSnapshot?
    @Published private(set) var placement: Placement = .unavailable
    @Published private(set) var images: [URL: UIImage] = [:]
    @Published private(set) var templateImages: [URL: UIImage] = [:]
    @Published private(set) var backgroundColor: UIColor = .clear
    private var renderedTemplateImages: [TemplateImageCacheKey: UIImage] = [:]
    private var permanentlyFailedTemplates: Set<URL> = []
    private var optionalTemplateAttempts: [URL: Int] = [:]
    private var inFlightOptionalTemplates: Set<URL> = []
    private var generation = 0
    private weak var webView: WKWebView?
    private var onError: ((String) -> Void)?
    var onHomeActivated: (() -> Bool)?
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

    private var supported: Bool { placement != .unavailable }

    var canPresent: Bool {
        supported && snapshot.map { snapshot in
            (snapshot.sidebar + snapshot.primary + snapshot.menu).allSatisfy { item in
                let hasImage = item.imageURL.map { images[$0] != nil } ?? true
                let hasTemplateOrFallback = item.templateImageURL.map {
                    templateImages[$0] != nil || item.systemImage != nil
                } ?? true
                return hasImage && hasTemplateOrFallback
            }
        } == true
    }

    nonisolated private static func decodeTemplatePNG(_ data: Data) -> UIImage? {
        guard data.count >= pngSignature.count,
              data.count <= maxTemplatePNGBytes,
              data.prefix(pngSignature.count).elementsEqual(pngSignature),
              let image = UIImage(data: data),
              let cgImage = image.cgImage,
              max(cgImage.width, cgImage.height) >= minTemplatePNGPixels,
              cgImage.width <= maxTemplatePNGPixels,
              cgImage.height <= maxTemplatePNGPixels else {
            return nil
        }
        return image
    }

    nonisolated private static func fetchTemplatePNG(from url: URL) async throws -> UIImage {
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await URLSession.shared.data(for: URLRequest(url: url, timeoutInterval: 5))
        } catch {
            throw TemplateLoadError.transient("Unable to load the bundled template toolbar icon.")
        }
        guard let statusCode = (response as? HTTPURLResponse)?.statusCode else {
            throw TemplateLoadError.transient("Unable to load the bundled template toolbar icon.")
        }
        guard statusCode == 200 else {
            if (400..<500).contains(statusCode) {
                throw TemplateLoadError.permanent("Unable to load the bundled template toolbar icon.")
            }
            throw TemplateLoadError.transient("Unable to load the bundled template toolbar icon.")
        }
        guard let image = decodeTemplatePNG(data) else {
            throw TemplateLoadError.permanent("Unable to load the bundled template toolbar icon.")
        }
        return image
    }

    private func loadOptionalTemplateImages(_ urls: Set<URL>) {
        for url in urls {
            guard templateImages[url] == nil,
                  !permanentlyFailedTemplates.contains(url),
                  !inFlightOptionalTemplates.contains(url),
                  optionalTemplateAttempts[url, default: 0] < Self.maxOptionalTemplateAttempts else {
                continue
            }
            inFlightOptionalTemplates.insert(url)
            optionalTemplateAttempts[url, default: 0] += 1
            Task { [weak self] in
                do {
                    let image = try await Self.fetchTemplatePNG(from: url)
                    self?.inFlightOptionalTemplates.remove(url)
                    self?.templateImages[url] = image
                } catch let error as TemplateLoadError {
                    self?.inFlightOptionalTemplates.remove(url)
                    if case .permanent = error {
                        self?.permanentlyFailedTemplates.insert(url)
                    }
                } catch {
                    self?.inFlightOptionalTemplates.remove(url)
                }
            }
        }
    }

    func renderedTemplateImage(for url: URL, pointSize: CGFloat, displayScale: CGFloat) -> UIImage? {
        guard let source = templateImages[url], let cgImage = source.cgImage else { return nil }
        let clampedPointSize = max(1, pointSize)
        let effectiveScale = max(1, displayScale)
        let key = TemplateImageCacheKey(
            url: url,
            pointSize: Int(clampedPointSize.rounded()),
            scalePercent: Int((effectiveScale * 100).rounded())
        )
        if let cached = renderedTemplateImages[key] {
            return cached
        }
        let format = UIGraphicsImageRendererFormat()
        format.scale = effectiveScale
        format.opaque = false
        format.preferredRange = .standard
        let canvasSize = CGSize(width: clampedPointSize, height: clampedPointSize)
        let rendered = UIGraphicsImageRenderer(size: canvasSize, format: format).image { ctx in
            ctx.cgContext.interpolationQuality = .high
            let srcWidth = CGFloat(cgImage.width)
            let srcHeight = CGFloat(cgImage.height)
            let fitScale = min(canvasSize.width / srcWidth, canvasSize.height / srcHeight)
            let drawWidth = srcWidth * fitScale
            let drawHeight = srcHeight * fitScale
            let drawRect = CGRect(
                x: (canvasSize.width - drawWidth) / 2,
                y: (canvasSize.height - drawHeight) / 2,
                width: drawWidth,
                height: drawHeight
            )
            source.draw(in: drawRect)
        }.withRenderingMode(.alwaysTemplate)
        renderedTemplateImages[key] = rendered
        return rendered
    }

    func setPlacement(_ value: Placement) {
        guard placement != value else { return }
        let wasSupported = supported
        placement = value
        if supported != wasSupported { notifyChange() }
    }

    func setLayout(_ value: NativeToolbarLayout) {
        guard layout != value else { return }
        layout = value
        notifyChange()
    }

    func setBackgroundColor(_ value: UIColor) {
        guard backgroundColor != value else { return }
        backgroundColor = value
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
            let templateImageURLs = Set(items.compactMap(\.templateImageURL))
            let requiredTemplateURLs = Set(items.compactMap { item in
                item.systemImage == nil ? item.templateImageURL : nil
            })
            let optionalTemplateURLs = templateImageURLs.subtracting(requiredTemplateURLs)
            guard imageURLs.union(templateImageURLs).allSatisfy({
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
                    var loadedTemplates: [URL: UIImage] = [:]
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
                        for url in requiredTemplateURLs where templateImages[url] == nil && loadedTemplates[url] == nil {
                            if permanentlyFailedTemplates.contains(url) {
                                throw TemplateLoadError.permanent("Unable to load the bundled template toolbar icon.")
                            }
                            do {
                                loadedTemplates[url] = try await Self.fetchTemplatePNG(from: url)
                            } catch let error as TemplateLoadError {
                                if case .permanent = error {
                                    permanentlyFailedTemplates.insert(url)
                                }
                                throw error
                            }
                        }
                    }
                    guard generation == publication else {
                        replyHandler(false, nil)
                        return
                    }
                    if loaded.count != images.count { images = loaded }
                    if !loadedTemplates.isEmpty {
                        templateImages.merge(loadedTemplates) { current, _ in current }
                    }
                    if snapshot != next { snapshot = next }
                    if supported, !optionalTemplateURLs.isEmpty {
                        loadOptionalTemplateImages(optionalTemplateURLs)
                    }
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

    func currentItem(_ id: String) -> (item: NativeToolbarItem, scope: String)? {
        guard supported, let snapshot,
              let item = (snapshot.sidebar + snapshot.primary + snapshot.menu).first(where: { $0.id == id }) else {
            return nil
        }
        return (item, snapshot.scope)
    }

    func activate(_ id: String, scope: String) {
        guard let item = item(id, scope: scope), !item.disabled, !item.busy, let webView else {
            onError?("This toolbar action is no longer available.")
            return
        }
        if id == "sidebar:home", onHomeActivated?() == true {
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
    private static let pageActionsActionID: Substring = "page-actions"
    private static let fallbackVisibilityPriority = ToolbarItemVisibilityPriority(lowerThan: .low)
    private static let visibilityPriorities: [Substring: ToolbarItemVisibilityPriority] = {
        let lowestToHighest: [Substring] = [
            "quick-chat",
            "automatic-notifications",
            pageActionsActionID,
            "live-voice",
            "sidebar:settings",
            "sidebar:toggle",
            "sidebar:home",
        ]
        var priorities: [Substring: ToolbarItemVisibilityPriority] = [:]
        var current: ToolbarItemVisibilityPriority?
        for actionID in lowestToHighest {
            let priority = current.map(ToolbarItemVisibilityPriority.init(higherThan:)) ?? .low
            priorities[actionID] = priority
            current = priority
        }
        return priorities
    }()

    @ObservedObject var browser: BrowserModel
    @ObservedObject var toolbar: NativeToolbar

    private var hasTopBar: Bool { toolbar.canPresent && toolbar.placement == .top }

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
                .ignoresSafeArea(edges: hasTopBar ? [.horizontal, .bottom] : .all)
                .background {
                    if hasTopBar {
                        Color(uiColor: toolbar.backgroundColor).ignoresSafeArea(.container, edges: .top)
                    }
                }
                .toolbar {
                    if toolbar.canPresent, let snapshot = toolbar.snapshot {
                        ForEach(entries(for: snapshot), id: \.id) { entry in
                            ToolbarItem(id: entry.id, placement: .topBarTrailing) {
                                NativeToolbarButton(toolbar: toolbar, id: entry.item.id)
                            }
                            .sharedBackgroundVisibility(.hidden)
                            .visibilityPriority(entry.priority)
                        }
                        if snapshot.hasPageActions {
                            ToolbarItem(id: "page-actions", placement: .topBarTrailing) {
                                NativeToolbarPageActionsMenu(toolbar: toolbar)
                            }
                            .sharedBackgroundVisibility(.hidden)
                            .visibilityPriority(Self.visibilityPriority(for: Self.pageActionsActionID))
                        }
                    }
                }
                .navigationBarTitleDisplayMode(.inline)
                .toolbarVisibility(toolbar.canPresent ? .automatic : .hidden, for: .navigationBar)
                .toolbarBackground(.hidden, for: .navigationBar)
        }
        .preferredColorScheme(colorScheme)
    }

    private static func visibilityPriority(for actionID: Substring) -> ToolbarItemVisibilityPriority {
        visibilityPriorities[actionID] ?? fallbackVisibilityPriority
    }

    private func entries(for snapshot: NativeToolbarSnapshot)
        -> [(id: String, item: NativeToolbarItem, priority: ToolbarItemVisibilityPriority)] {
        snapshot.globalItems.map { item in
            (item.id, item, Self.visibilityPriority(for: item.actionID))
        }
    }
}

@available(iOS 27.1, *)
private struct NativeToolbarPageActionsMenu: View {
    @ObservedObject var toolbar: NativeToolbar

    var body: some View {
        if let snapshot = toolbar.snapshot, snapshot.hasPageActions {
            Menu {
                if !snapshot.quickPageItems.isEmpty {
                    ControlGroup {
                        ForEach(snapshot.quickPageItems) { item in
                            NativeToolbarButton(toolbar: toolbar, id: item.id, scope: snapshot.scope)
                        }
                    }
                    .id(snapshot.scope)
                }
                ForEach(snapshot.pageSections) { section in
                    if let label = section.label {
                        Section(label) {
                            ForEach(section.items) { item in
                                NativeToolbarButton(toolbar: toolbar, id: item.id, scope: snapshot.scope)
                            }
                        }
                    } else {
                        Section {
                            ForEach(section.items) { item in
                                NativeToolbarButton(toolbar: toolbar, id: item.id, scope: snapshot.scope)
                            }
                        }
                    }
                }
            } label: {
                Label("Actions", systemImage: "list.bullet")
            }
            .tint(snapshot.symbolTint)
            .accessibilityLabel("Actions")
            .help("Actions")
        }
    }
}

@available(iOS 27.1, *)
private struct NativeToolbarButton: View {
    private static let toolbarTemplatePointSize: CGFloat = 28
    private static let menuTemplatePointSize: CGFloat = 22

    @Environment(\.displayScale) private var displayScale
    @ObservedObject var toolbar: NativeToolbar
    let id: String
    var scope: String? = nil

    var body: some View {
        let resolved: (item: NativeToolbarItem, scope: String)? = if let scope {
            toolbar.item(id, scope: scope).map { ($0, scope) }
        } else {
            toolbar.currentItem(id)
        }
        if let resolved {
            let item = resolved.item
            let activeScope = resolved.scope
            let label = id == "sidebar:home" ? "Home" : id == "sidebar:settings" ? "Clanky Settings" : item.label
            let templatePointSize = scope == nil ? Self.toolbarTemplatePointSize : Self.menuTemplatePointSize
            let templateImage = item.templateImageURL.flatMap {
                toolbar.renderedTemplateImage(for: $0, pointSize: templatePointSize, displayScale: displayScale)
            }
            let button = Button(role: item.destructive ? .destructive : nil) {
                toolbar.activate(id, scope: activeScope)
            } label: {
                if item.busy {
                    Label(label, systemImage: "hourglass")
                } else if let url = item.imageURL, let image = toolbar.images[url] {
                    Image(uiImage: image)
                        .renderingMode(.original)
                        .resizable()
                        .scaledToFit()
                        .frame(width: 28, height: 28)
                } else if let templateImage {
                    Label {
                        Text(label)
                    } icon: {
                        Image(uiImage: templateImage)
                            .renderingMode(.template)
                    }
                } else if let symbol = item.systemImage {
                    Label(label, systemImage: symbol)
                        .symbolVariant(item.active ? .fill : .none)
                } else {
                    Text(label)
                }
            }
            .accessibilityLabel(label)
            .accessibilityValue(item.busy ? "In progress" : "")
            .help(label)
            .disabled(item.disabled || item.busy)

            if item.destructive {
                // Do not let the menu trigger's tint override the system destructive symbol.
                button.tint(nil)
            } else if item.imageURL != nil || (item.systemImage == nil && templateImage == nil) {
                button
            } else {
                let tint = toolbar.snapshot?.symbolTint ?? .accentColor
                // Some symbols, including sidebar.left, have no filled variant.
                button.tint(item.active ? tint.mix(with: .primary, by: 0.45) : tint)
            }
        }
    }
}
#endif
