import Foundation
import Network
import UniformTypeIdentifiers

/// A loopback origin keeps bundled content eligible for Web Crypto, Web Locks and workers.
final class AssetServer: @unchecked Sendable {
    private static let documentEntryPaths: Set<String> = [
        "index.html", "api/index.html", "local/index.html", "collaboration/index.html",
    ]
    // Unprivileged non-ephemeral range on Darwin (ephemeral ports start at 49152).
    private static let preferredPortRange: ClosedRange<UInt16> = 10_000...49_151
    // All other WHATWG blocked ports are below preferredPortRange.
    private static let browserBlockedPorts: Set<UInt16> = [10_080]
    private static let automaticPortAttempts = 16
    private static let ephemeralFallbackAttempts = 8
    private var root: URL
    private var pendingRoot: URL?
    private var retainedRoots: [URL]
    private var localAPI: URL?
    private let requestedPort: UInt16?
    private let queue = DispatchQueue(label: "clanky.assets")
    private var listener: NWListener?
    private var boundPort: UInt16?
    private var connections: [UUID: NWConnection] = [:]
    private let healthToken = UUID().uuidString
    // Set before start; all listener/connection state is confined to queue.
    let onFailure: @Sendable (Error) -> Void
    let onRootPromoted: (@Sendable (URL) -> Void)?

    init(
        root: URL,
        pendingRoot: URL? = nil,
        retainedRoots: [URL] = [],
        port: UInt16? = nil,
        localAPI: URL? = nil,
        onRootPromoted: (@Sendable (URL) -> Void)? = nil,
        onFailure: @escaping @Sendable (Error) -> Void = { error in
            NSLog("Clanky asset server failed: %@", error.localizedDescription)
        }
    ) {
        self.root = root.resolvingSymlinksInPath()
        let resolvedPending = pendingRoot?.resolvingSymlinksInPath()
        self.pendingRoot = resolvedPending == self.root ? nil : resolvedPending
        var seen: Set<URL> = [self.root]
        self.retainedRoots = retainedRoots.map { $0.resolvingSymlinksInPath() }.filter { seen.insert($0).inserted }
        self.localAPI = localAPI
        self.requestedPort = port
        self.onRootPromoted = onRootPromoted
        self.onFailure = onFailure
    }

    static func isPortUnavailableError(_ error: Error) -> Bool {
        if case let NWError.posix(code) = error {
            return code == .EADDRINUSE || code == .EACCES || code == .EADDRNOTAVAIL
        }
        if let posix = error as? POSIXError {
            return posix.code == .EADDRINUSE || posix.code == .EACCES || posix.code == .EADDRNOTAVAIL
        }
        return false
    }

    func start() async throws -> URL {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<URL, Error>) in
            queue.async {
                self.listen(attempt: 0, continuation: continuation)
            }
        }
    }

    private func nextAutomaticPort(attempt: Int) -> NWEndpoint.Port {
        if attempt < Self.automaticPortAttempts {
            for _ in 0..<8 {
                let candidate = UInt16.random(in: Self.preferredPortRange)
                if !Self.browserBlockedPorts.contains(candidate),
                   localAPI?.port != Int(candidate),
                   let endpointPort = NWEndpoint.Port(rawValue: candidate) {
                    return endpointPort
                }
            }
        }
        return .any
    }

    private func listen(attempt: Int, continuation: CheckedContinuation<URL, Error>) {
        let maxAutomaticAttempts = Self.automaticPortAttempts + Self.ephemeralFallbackAttempts
        let targetPort = requestedPort.flatMap(NWEndpoint.Port.init(rawValue:)) ?? nextAutomaticPort(attempt: attempt)
        do {
            let parameters = NWParameters.tcp
            parameters.allowLocalEndpointReuse = true
            parameters.requiredLocalEndpoint = .hostPort(host: .ipv4(.loopback), port: targetPort)
            let listener = try NWListener(using: parameters)
            self.listener = listener
            var started = false
            var finished = false
            var retired = false
            let timeout = DispatchWorkItem {
                guard !finished else { return }
                finished = true
                retired = true
                listener.cancel()
                if self.listener === listener { self.listener = nil }
                continuation.resume(throwing: NWError.posix(.ETIMEDOUT))
            }
            queue.asyncAfter(deadline: .now() + 3, execute: timeout)
            listener.stateUpdateHandler = { state in
                guard !retired else { return }
                switch state {
                case .ready where !finished:
                    timeout.cancel()
                    guard let port = listener.port?.rawValue, port != 0 else {
                        finished = true
                        retired = true
                        listener.cancel()
                        if self.listener === listener { self.listener = nil }
                        continuation.resume(throwing: NWError.posix(.EADDRNOTAVAIL))
                        return
                    }
                    // Keep the optional controller's port available even before it starts,
                    // and avoid browser-blocked ports.
                    if self.localAPI?.port == Int(port) || Self.browserBlockedPorts.contains(port) {
                        retired = true
                        listener.cancel()
                        if self.listener === listener { self.listener = nil }
                        if self.requestedPort == nil, attempt + 1 < maxAutomaticAttempts {
                            self.listen(attempt: attempt + 1, continuation: continuation)
                        } else {
                            finished = true
                            continuation.resume(throwing: NWError.posix(.EADDRINUSE))
                        }
                        return
                    }
                    self.boundPort = port
                    started = true
                    finished = true
                    continuation.resume(returning: URL(string: "http://127.0.0.1:\(port)/")!)
                case .failed(let error), .waiting(let error):
                    timeout.cancel()
                    retired = true
                    listener.cancel()
                    if self.listener === listener { self.listener = nil }
                    if !finished {
                        if self.requestedPort == nil, Self.isPortUnavailableError(error),
                           attempt + 1 < maxAutomaticAttempts {
                            self.listen(attempt: attempt + 1, continuation: continuation)
                            return
                        }
                        finished = true
                        continuation.resume(throwing: error)
                    } else if started {
                        self.onFailure(error)
                    }
                case .cancelled where !finished:
                    timeout.cancel()
                    finished = true
                    retired = true
                    if self.listener === listener { self.listener = nil }
                    continuation.resume(throwing: CancellationError())
                case .cancelled where started:
                    retired = true
                    if self.listener === listener { self.listener = nil }
                    self.onFailure(CancellationError())
                default:
                    break
                }
            }
            listener.newConnectionHandler = { self.accept($0) }
            listener.start(queue: queue)
        } catch {
            if self.requestedPort == nil, Self.isPortUnavailableError(error),
               attempt + 1 < maxAutomaticAttempts {
                self.listen(attempt: attempt + 1, continuation: continuation)
                return
            }
            continuation.resume(throwing: error)
        }
    }

    func stop() async {
        await withCheckedContinuation { continuation in
            queue.async {
                let listener = self.listener
                self.listener = nil
                self.boundPort = nil
                for connection in self.connections.values { connection.cancel() }
                self.connections.removeAll()
                guard let listener else {
                    continuation.resume()
                    return
                }
                listener.newConnectionHandler = nil
                if listener.state == .cancelled {
                    listener.stateUpdateHandler = nil
                    continuation.resume()
                    return
                }
                listener.stateUpdateHandler = { state in
                    if case .cancelled = state {
                        listener.stateUpdateHandler = nil
                        continuation.resume()
                    }
                }
                listener.cancel()
            }
        }
    }

    func updateRoot(_ root: URL) async {
        await withCheckedContinuation { continuation in
            queue.async {
                self.root = root.resolvingSymlinksInPath()
                self.pendingRoot = nil
                continuation.resume()
            }
        }
    }

    /// Stages a controller-aligned frontend root so the next top-level HTML load promotes it atomically.
    func stageRoot(_ nextRoot: URL?) async {
        await withCheckedContinuation { continuation in
            queue.async {
                let resolved = nextRoot?.resolvingSymlinksInPath()
                self.pendingRoot = resolved == self.root ? nil : resolved
                continuation.resume()
            }
        }
    }

    /// Returns every snapshot root currently served, pending promotion, or retained for existing windows.
    func liveRoots() async -> Set<URL> {
        await withCheckedContinuation { continuation in
            queue.async {
                var roots: Set<URL> = [self.root]
                if let pending = self.pendingRoot {
                    roots.insert(pending)
                }
                for retained in self.retainedRoots {
                    roots.insert(retained)
                }
                continuation.resume(returning: roots)
            }
        }
    }

    func updateLocalAPI(_ url: URL) async {
        await withCheckedContinuation { continuation in
            queue.async {
                self.localAPI = url
                continuation.resume()
            }
        }
    }

    func checkHealth(at origin: URL) async throws {
        let listening = await withCheckedContinuation { continuation in
            queue.async {
                continuation.resume(returning: self.listener?.state == .ready)
            }
        }
        guard listening else { throw NWError.posix(.ENOTCONN) }
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 1
        configuration.timeoutIntervalForResource = 2
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }
        let request = URLRequest(url: origin.appendingPathComponent(".clanky-health"),
                                 cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 1)
        let (data, response) = try await session.data(for: request)
        guard response.url == request.url, (response as? HTTPURLResponse)?.statusCode == 200,
              data == Data(healthToken.utf8) else {
            throw NSError(domain: "Clanky", code: 6, userInfo: [
                NSLocalizedDescriptionKey: "The local UI listener did not answer its health check."
            ])
        }
    }

    private func accept(_ connection: NWConnection) {
        guard connections.count < 64 else {
            connection.cancel()
            return
        }
        let id = UUID()
        connections[id] = connection
        let timeout = DispatchWorkItem { self.finish(id) }
        queue.asyncAfter(deadline: .now() + 5, execute: timeout)
        connection.stateUpdateHandler = { state in
            if case .failed = state {
                timeout.cancel()
                self.finish(id)
            }
        }
        connection.start(queue: queue)
        receive(connection, id: id, buffer: Data(), timeout: timeout)
    }

    private func receive(_ connection: NWConnection, id: UUID, buffer: Data, timeout: DispatchWorkItem) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { data, _, complete, error in
            var buffer = buffer
            if let data { buffer.append(data) }
            if let end = buffer.range(of: Data("\r\n\r\n".utf8)) {
                self.respond(connection, id: id, header: Data(buffer[..<end.lowerBound]), timeout: timeout)
            } else if buffer.count >= 16_384 || complete || error != nil {
                timeout.cancel()
                self.finish(id)
            } else {
                self.receive(connection, id: id, buffer: buffer, timeout: timeout)
            }
        }
    }

    private func respond(_ connection: NWConnection, id: UUID, header: Data, timeout: DispatchWorkItem) {
        let lines = String(decoding: header, as: UTF8.self).components(separatedBy: "\r\n")
        let request = (lines.first ?? "").split(separator: " ")
        let host = lines.dropFirst().first { $0.lowercased().hasPrefix("host:") }?
            .dropFirst(5).trimmingCharacters(in: .whitespaces)
        guard request.count == 3, request[2] == "HTTP/1.1",
              let port = boundPort, host == "127.0.0.1:\(port)" else {
            send(connection, id: id, status: "400 Bad Request", timeout: timeout)
            return
        }
        guard request[0] == "GET" || request[0] == "HEAD" else {
            send(connection, id: id, status: "405 Method Not Allowed", timeout: timeout)
            return
        }
        let target = String(request[1])
        guard target.hasPrefix("/"), !target.hasPrefix("//"),
              let path = target.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false)
                .first?.removingPercentEncoding,
              !path.contains("\\"), !path.contains("\0"),
              !path.split(separator: "/").contains(where: { $0 == "." || $0 == ".." }) else {
            send(connection, id: id, status: "400 Bad Request", timeout: timeout)
            return
        }
        var relative = String(path.dropFirst())
        if relative.hasSuffix("/") || relative.isEmpty { relative += "index.html" }
        if relative == ".clanky-health" {
            send(connection, id: id, status: "200 OK", body: Data(healthToken.utf8),
                 head: request[0] == "HEAD", timeout: timeout)
            return
        }
        do {
            let isDocumentEntry = Self.documentEntryPaths.contains(relative)
            if request[0] == "GET", isDocumentEntry, let pending = self.pendingRoot {
                let previous = self.root
                if previous != pending {
                    self.retainedRoots.removeAll { $0 == previous || $0 == pending }
                    self.retainedRoots.insert(previous, at: 0)
                }
                self.root = pending
                self.pendingRoot = nil
                self.onRootPromoted?(pending)
            }
            let body: Data
            let type: String
            if localAPI != nil && relative.hasPrefix("local/") {
                relative = "api/" + relative.dropFirst("local/".count)
            }
            guard let file = resolveAssetFile(relative: relative, allowRetainedFallback: !isDocumentEntry) else {
                send(connection, id: id, status: "404 Not Found", timeout: timeout)
                return
            }
            if relative == "api/webapp-client.json" || relative == "collaboration/webapp-client.json" {
                guard var config = try JSONSerialization.jsonObject(with: Data(contentsOf: file)) as? [String: Any],
                      let mode = config["mode"] as? String,
                      mode == "remote" || mode == "external" else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                config["connectionPickerUrl"] = "../"
                if path == "/local/webapp-client.json", let localAPI {
                    guard mode == "remote" else { throw CocoaError(.fileReadCorruptFile) }
                    config["apiBaseUrl"] = localAPI.absoluteString
                }
                body = try JSONSerialization.data(withJSONObject: config)
                type = "application/json"
            } else {
                body = try Data(contentsOf: file, options: .mappedIfSafe)
                type = file.pathExtension == "js" ? "text/javascript"
                    : UTType(filenameExtension: file.pathExtension)?.preferredMIMEType ?? "application/octet-stream"
            }
            send(connection, id: id, status: "200 OK", body: body, type: type,
                 head: request[0] == "HEAD", timeout: timeout)
        } catch {
            NSLog("Clanky could not read bundled asset %@: %@", relative, error.localizedDescription)
            send(connection, id: id, status: "500 Internal Server Error", timeout: timeout)
        }
    }

    private func resolveAssetFile(relative: String, allowRetainedFallback: Bool) -> URL? {
        let candidates = allowRetainedFallback ? ([root] + retainedRoots) : [root]
        for candidateRoot in candidates {
            let file = candidateRoot.appendingPathComponent(relative).resolvingSymlinksInPath()
            guard file.path.hasPrefix(candidateRoot.path + "/") else {
                continue
            }
            var directory: ObjCBool = false
            if FileManager.default.fileExists(atPath: file.path, isDirectory: &directory),
               !directory.boolValue {
                return file
            }
        }
        return nil
    }

    private func send(_ connection: NWConnection, id: UUID, status: String, body: Data = Data(),
                      type: String = "text/plain", head: Bool = false, timeout: DispatchWorkItem) {
        let header = "HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nContent-Length: \(body.count)\r\n"
            + "Cache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n"
        connection.send(content: Data(header.utf8), completion: .contentProcessed { error in
            if error != nil || head || body.isEmpty {
                timeout.cancel()
                self.finish(id)
            } else {
                connection.send(content: body, completion: .contentProcessed { _ in
                    timeout.cancel()
                    self.finish(id)
                })
            }
        })
    }

    private func finish(_ id: UUID) {
        connections.removeValue(forKey: id)?.cancel()
    }
}
