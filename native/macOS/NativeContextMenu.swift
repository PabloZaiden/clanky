import AppKit
import WebKit

struct NativeContextMenuItem: Decodable, Equatable {
    let id: String
    let label: String
    let systemImage: String?
    let group: String?
    let groupLabel: String?
    let disabled: Bool
    let destructive: Bool
}

struct NativeContextMenuSection: Equatable {
    let label: String?
    let items: [NativeContextMenuItem]
}

struct NativeContextMenuRequest: Decodable, Equatable {
    let version: Int
    let x: Double
    let y: Double
    let ariaLabel: String?
    let items: [NativeContextMenuItem]
}

enum NativeContextMenuBuilder {
    static func partition(_ items: [NativeContextMenuItem]) -> [NativeContextMenuSection] {
        let nonDestructive = items.filter { !$0.destructive }
        let destructive = items.filter { $0.destructive }
        var sections: [(group: String?, label: String?, items: [NativeContextMenuItem])] = []
        var sectionIndexByGroup: [String: Int] = [:]
        for item in nonDestructive {
            let trimmedGroup = item.group?.trimmingCharacters(in: .whitespacesAndNewlines)
            let group = trimmedGroup?.isEmpty == false ? trimmedGroup : nil
            let trimmedLabel = item.groupLabel?.trimmingCharacters(in: .whitespacesAndNewlines)
            let label = trimmedLabel?.isEmpty == false ? trimmedLabel : nil
            if let group, let existingIndex = sectionIndexByGroup[group] {
                if sections[existingIndex].label == nil, let label {
                    sections[existingIndex].label = label
                }
                sections[existingIndex].items.append(item)
            } else if group == nil, let last = sections.last, last.group == nil {
                let lastIndex = sections.count - 1
                if sections[lastIndex].label == nil, let label {
                    sections[lastIndex].label = label
                }
                sections[lastIndex].items.append(item)
            } else {
                if let group {
                    sectionIndexByGroup[group] = sections.count
                }
                sections.append((group: group, label: label, items: [item]))
            }
        }
        if !destructive.isEmpty {
            sections.append((group: nil, label: nil, items: destructive))
        }
        return sections.map { NativeContextMenuSection(label: $0.label, items: $0.items) }
    }

    static func validate(_ request: NativeContextMenuRequest) -> Bool {
        guard request.version == 1,
              request.x.isFinite,
              request.y.isFinite,
              !request.items.isEmpty,
              request.items.allSatisfy({ !$0.id.isEmpty && !$0.label.isEmpty }),
              Set(request.items.map(\.id)).count == request.items.count else {
            return false
        }
        return true
    }
}

@MainActor
private final class NativeContextMenuTarget: NSObject {
    var selectedID: String?

    @objc func selectItem(_ sender: NSMenuItem) {
        selectedID = sender.representedObject as? String
    }
}

@MainActor
final class NativeContextMenu: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "webappContextMenu"
    private static let allowedPrefixes = ["/api", "/local", "/collaboration"]

    private let origin: URL
    private weak var webView: WKWebView?

    init(origin: URL) {
        self.origin = origin
        super.init()
    }

    func install(in controller: WKUserContentController) {
        controller.addScriptMessageHandler(self, contentWorld: .page, name: Self.handlerName)
        controller.addUserScript(WKUserScript(source: """
        window.webappNativeContextMenu = {
          show: request => window.webkit.messageHandlers.webappContextMenu.postMessage(request)
        };
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func connect(to webView: WKWebView) {
        self.webView = webView
    }

    func userContentController(
        _ userContentController: WKUserContentController,
        didReceive message: WKScriptMessage,
        replyHandler: @escaping (Any?, String?) -> Void
    ) {
        let securityOrigin = message.frameInfo.securityOrigin
        guard message.frameInfo.isMainFrame,
              let webView = message.webView,
              webView === self.webView,
              securityOrigin.protocol == origin.scheme,
              securityOrigin.host == origin.host,
              securityOrigin.port == origin.port,
              let path = message.frameInfo.request.url?.path,
              Self.allowedPrefixes.contains(where: { path == $0 || path.hasPrefix($0 + "/") }) else {
            replyHandler(nil, "Native context menu requests require the bundled client.")
            return
        }
        guard JSONSerialization.isValidJSONObject(message.body) else {
            replyHandler(nil, "Invalid native context menu request.")
            return
        }
        let request: NativeContextMenuRequest
        do {
            let data = try JSONSerialization.data(withJSONObject: message.body)
            request = try JSONDecoder().decode(NativeContextMenuRequest.self, from: data)
        } catch {
            replyHandler(nil, "Invalid native context menu request: \(error.localizedDescription)")
            return
        }
        guard NativeContextMenuBuilder.validate(request) else {
            replyHandler(nil, "Invalid native context menu request.")
            return
        }

        // Present outside the synchronous WebKit message callback so modal menu tracking cannot stall IPC.
        DispatchQueue.main.async { [weak self, weak webView] in
            guard let self, let webView, webView === self.webView, webView.window != nil else {
                replyHandler(NSNull(), nil)
                return
            }
            let selectedID = self.present(request, in: webView)
            replyHandler(selectedID ?? NSNull(), nil)
        }
    }

    private func present(_ request: NativeContextMenuRequest, in webView: WKWebView) -> String? {
        let menu = NSMenu(title: request.ariaLabel ?? "")
        menu.autoenablesItems = false
        let target = NativeContextMenuTarget()
        let sections = NativeContextMenuBuilder.partition(request.items)

        for (sectionIndex, section) in sections.enumerated() {
            if sectionIndex > 0 {
                menu.addItem(.separator())
            }
            if let label = section.label {
                if #available(macOS 14.0, *) {
                    menu.addItem(.sectionHeader(title: label))
                } else {
                    let header = NSMenuItem(title: label, action: nil, keyEquivalent: "")
                    header.isEnabled = false
                    menu.addItem(header)
                }
            }
            for item in section.items {
                let menuItem = NSMenuItem(
                    title: item.label,
                    action: item.disabled ? nil : #selector(NativeContextMenuTarget.selectItem(_:)),
                    keyEquivalent: ""
                )
                menuItem.target = target
                menuItem.representedObject = item.id
                menuItem.isEnabled = !item.disabled
                if item.destructive && !item.disabled {
                    menuItem.attributedTitle = NSAttributedString(
                        string: item.label,
                        attributes: [
                            .foregroundColor: NSColor.systemRed,
                            .font: NSFont.menuFont(ofSize: 0),
                        ]
                    )
                }
                if let symbol = item.systemImage, !symbol.isEmpty,
                   var image = NSImage(systemSymbolName: symbol, accessibilityDescription: item.label) {
                    if item.destructive && !item.disabled {
                        image = image.withSymbolConfiguration(
                            NSImage.SymbolConfiguration(paletteColors: [.systemRed])
                        ) ?? image
                    }
                    menuItem.image = image
                }
                menu.addItem(menuItem)
            }
        }

        let bounds = webView.bounds
        let rawY = webView.isFlipped ? request.y : (Double(bounds.height) - request.y)
        let clampedX = min(max(request.x, 0), Double(bounds.width))
        let clampedY = min(max(rawY, 0), Double(bounds.height))
        _ = menu.popUp(positioning: nil, at: NSPoint(x: clampedX, y: clampedY), in: webView)
        return target.selectedID
    }
}
