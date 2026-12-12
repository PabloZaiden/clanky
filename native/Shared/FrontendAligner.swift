import CryptoKit
import Foundation

enum FrontendAlignmentOutcome: Sendable {
    case alreadyAligned(bundledHash: String, activeHash: String)
    case staged(root: URL, bundledHash: String, activeHash: String, previousHash: String?)
    case unavailable
}

/// Aligns the locally served static frontend with the connected Clanky controller
/// by fetching and verifying `/api/frontend/*` packages silently in the background.
actor FrontendAligner {
    private struct ManifestReference: Codable, Sendable {
        let manifest: String
        let bytes: Int
        let sha256: String
    }

    private struct BuildInfo: Codable, Sendable {
        let revision: String
        let version: String
        let builtAt: String
        let update: ManifestReference
    }

    private struct Asset: Decodable, Sendable {
        let path: String
        let bytes: Int
        let sha256: String
    }

    private struct Manifest: Decodable, Sendable {
        let revision: String
        let version: String
        let files: [Asset]
    }

    private struct Snapshot: Sendable {
        let root: URL
        let info: BuildInfo
        let manifest: Manifest
    }

    private struct Selection: Codable {
        let bundled: String
        let active: String
        let previous: String?
    }

    private struct AlignmentError: LocalizedError {
        let message: String
        var errorDescription: String? { message }
    }

    private static let requiredPaths: Set<String> = [
        "index.html", "api/index.html", "api/webapp-client.json",
        "collaboration/index.html", "collaboration/webapp-client.json",
    ]
    private let storage: URL
    private let files = FileManager.default

    init(storage: URL) {
        self.storage = storage
    }

    static func defaultStorageDirectory() throws -> URL {
        let support = try FileManager.default.url(
            for: .applicationSupportDirectory, in: .userDomainMask, appropriateFor: nil, create: true
        )
        let directory = support
            .appendingPathComponent("Clanky", isDirectory: true)
            .appendingPathComponent("FrontendAlignment", isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        return directory
    }

    /// Restores the last verified aligned frontend on startup without making network requests.
    /// A newly installed app's bundled frontend automatically supersedes selections from older builds.
    func restoreInitialRoot(bundledRoot: URL) -> URL {
        cleanupIncompleteStagingDirectories()
        guard let bundled = try? loadSnapshot(bundledRoot) else {
            return bundledRoot
        }
        let selectionFile = storage.appendingPathComponent("selection.json")
        guard files.fileExists(atPath: selectionFile.path) else {
            return bundled.root
        }
        do {
            let selection = try JSONDecoder().decode(Selection.self, from: read(selectionFile, limit: 4096))
            guard isHash(selection.bundled), isHash(selection.active),
                  selection.previous.map({ isHash($0) }) ?? true else {
                throw AlignmentError(message: "The saved frontend alignment selection is invalid.")
            }
            guard selection.bundled == bundled.info.update.sha256 else {
                return bundled.root
            }
            if selection.active == bundled.info.update.sha256 {
                return bundled.root
            }
            do {
                return try savedSnapshot(selection.active).root
            } catch {
                NSLog("Clanky could not restore aligned frontend: %@", error.localizedDescription)
                if let previous = selection.previous {
                    if previous == bundled.info.update.sha256 {
                        return bundled.root
                    }
                    return try savedSnapshot(previous).root
                }
                return bundled.root
            }
        } catch {
            NSLog("Clanky could not read saved frontend alignment selection: %@", error.localizedDescription)
            return bundled.root
        }
    }

    /// Checks whether the connected controller serves a different frontend package than `activeRoot`,
    /// downloads and verifies it in the background when needed, and returns the prepared outcome
    /// without mutating `selection.json` or pruning existing directories until the caller commits.
    func alignWithController(
        endpoint: URL,
        activeRoot: URL,
        bundledRoot: URL,
        trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)? = nil
    ) async -> FrontendAlignmentOutcome {
        guard let bundled = try? loadSnapshot(bundledRoot),
              let active = try? loadSnapshot(activeRoot) else {
            return .unavailable
        }
        let source = frontendEndpointBase(for: endpoint)
        let configuration = URLSessionConfiguration.ephemeral
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        configuration.urlCache = nil
        configuration.timeoutIntervalForRequest = 10
        configuration.timeoutIntervalForResource = 30
        let session = URLSession(configuration: configuration)
        defer { session.invalidateAndCancel() }

        do {
            let info = try await deadline(seconds: 5) {
                try await self.fetchBuildInfo(from: source, session: session, trust: trust)
            }
            try Task.checkCancellation()

            if isAligned(server: info, with: active.info) {
                return .alreadyAligned(
                    bundledHash: bundled.info.update.sha256,
                    activeHash: active.info.update.sha256
                )
            }

            if isAligned(server: info, with: bundled.info) {
                let previousHash: String? = (
                    active.root != bundled.root
                    && active.root.deletingLastPathComponent().standardizedFileURL == storage.standardizedFileURL
                ) ? active.info.update.sha256 : nil
                return .staged(
                    root: bundled.root,
                    bundledHash: bundled.info.update.sha256,
                    activeHash: bundled.info.update.sha256,
                    previousHash: previousHash
                )
            }

            let aligned = try await deadline(seconds: 120) {
                try await self.stageSnapshot(
                    info, from: source, session: session, trust: trust,
                    active: active, bundled: bundled
                )
            }
            try Task.checkCancellation()

            let previousHash: String? = (
                active.root != bundled.root
                && active.root.deletingLastPathComponent().standardizedFileURL == storage.standardizedFileURL
                && active.info.update.sha256 != info.update.sha256
            ) ? active.info.update.sha256 : nil
            return .staged(
                root: aligned.root,
                bundledHash: bundled.info.update.sha256,
                activeHash: info.update.sha256,
                previousHash: previousHash
            )
        } catch is CancellationError {
            return .unavailable
        } catch {
            NSLog("Clanky frontend alignment skipped for %@: %@", endpoint.absoluteString, error.localizedDescription)
            return .unavailable
        }
    }

    /// Atomically persists `selection.json` and prunes unused snapshot directories while keeping
    /// all live asset server roots (active, pending, and retained for open windows) intact.
    func commitSelection(
        bundledHash: String,
        activeHash: String,
        previousHash: String?,
        preserveExistingPrevious: Bool,
        liveRoots: Set<URL>
    ) {
        do {
            try files.createDirectory(at: storage, withIntermediateDirectories: true)
            var resolvedPrevious = previousHash == activeHash ? nil : previousHash
            if preserveExistingPrevious, resolvedPrevious == nil,
               let existing = readSavedSelection(),
               existing.bundled == bundledHash,
               existing.active == activeHash,
               let savedPrevious = existing.previous,
               savedPrevious != activeHash {
                resolvedPrevious = savedPrevious
            }
            let selection = Selection(bundled: bundledHash, active: activeHash, previous: resolvedPrevious)
            try JSONEncoder().encode(selection).write(
                to: storage.appendingPathComponent("selection.json"), options: .atomic
            )
            var retained = Set([activeHash, resolvedPrevious].compactMap { $0 })
            for root in liveRoots {
                retained.insert(root.lastPathComponent)
            }
            for child in try files.contentsOfDirectory(at: storage, includingPropertiesForKeys: nil) {
                if isHash(child.lastPathComponent), !retained.contains(child.lastPathComponent) {
                    try? files.removeItem(at: child)
                }
            }
        } catch {
            NSLog("Clanky could not persist frontend alignment selection: %@", error.localizedDescription)
        }
    }

    private func readSavedSelection() -> Selection? {
        let selectionFile = storage.appendingPathComponent("selection.json")
        guard files.fileExists(atPath: selectionFile.path),
              let data = try? read(selectionFile, limit: 4096),
              let selection = try? JSONDecoder().decode(Selection.self, from: data),
              isHash(selection.bundled), isHash(selection.active),
              selection.previous.map({ isHash($0) }) ?? true else {
            return nil
        }
        return selection
    }

    private func frontendEndpointBase(for endpoint: URL) -> URL {
        var components = URLComponents(url: endpoint, resolvingAgainstBaseURL: false) ?? URLComponents()
        let trimmed = components.path.replacingOccurrences(of: "/+$", with: "", options: .regularExpression)
        components.path = trimmed + "/api/frontend/"
        components.query = nil
        components.fragment = nil
        return components.url ?? endpoint.appendingPathComponent("api/frontend", isDirectory: true)
    }

    private func isAligned(server: BuildInfo, with local: BuildInfo) -> Bool {
        let development = server.version.hasSuffix("-development") || local.version.hasSuffix("-development")
        if !development {
            return server.version == local.version && server.revision == local.revision
        }
        return server.update.sha256 == local.update.sha256
    }

    private func cleanupIncompleteStagingDirectories() {
        guard files.fileExists(atPath: storage.path),
              let children = try? files.contentsOfDirectory(at: storage, includingPropertiesForKeys: nil) else {
            return
        }
        for child in children {
            if child.lastPathComponent.hasPrefix("staging-"),
               UUID(uuidString: String(child.lastPathComponent.dropFirst(8))) != nil {
                try? files.removeItem(at: child)
            }
        }
    }

    private func fetchBuildInfo(
        from source: URL,
        session: URLSession,
        trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?
    ) async throws -> BuildInfo {
        let data = try await downloadData("build-info.json", from: source, session: session, trust: trust, limit: 65_536)
        let info = try JSONDecoder().decode(BuildInfo.self, from: data)
        try validate(info)
        return info
    }

    private func stageSnapshot(
        _ info: BuildInfo,
        from source: URL,
        session: URLSession,
        trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?,
        active: Snapshot,
        bundled: Snapshot
    ) async throws -> Snapshot {
        let target = storage.appendingPathComponent(info.update.sha256)
        if files.fileExists(atPath: target.path) {
            do {
                let cached = try savedSnapshot(info.update.sha256)
                guard cached.info.revision == info.revision, cached.info.version == info.version else {
                    throw AlignmentError(message: "The cached frontend does not match this controller.")
                }
                return cached
            } catch {
                NSLog("Clanky could not reuse cached aligned frontend: %@", error.localizedDescription)
            }
        }
        let manifestData = try await downloadData(
            info.update.manifest, from: source, session: session, trust: trust, limit: info.update.bytes
        )
        let manifest = try decodeManifest(manifestData, info: info)
        try files.createDirectory(at: storage, withIntermediateDirectories: true)
        let staging = storage.appendingPathComponent("staging-\(UUID().uuidString)")
        try files.createDirectory(at: staging, withIntermediateDirectories: false)
        defer {
            if files.fileExists(atPath: staging.path) {
                try? files.removeItem(at: staging)
            }
        }

        var candidates: [String: URL] = [:]
        for snapshot in [bundled, active] {
            for asset in snapshot.manifest.files {
                candidates[asset.sha256] = snapshot.root.appendingPathComponent(asset.path)
            }
        }
        var verified: [String: URL] = [:]
        for asset in manifest.files {
            try Task.checkCancellation()
            let destination = staging.appendingPathComponent(asset.path)
            try files.createDirectory(at: destination.deletingLastPathComponent(), withIntermediateDirectories: true)
            if verified[asset.sha256] == nil, let candidate = candidates[asset.sha256] {
                if (try? verify(candidate, asset: asset)) != nil {
                    verified[asset.sha256] = candidate
                }
            }
            if let local = verified[asset.sha256] {
                try files.copyItem(at: local, to: destination)
            } else {
                let temporary = try await download(asset.path, from: source, session: session, trust: trust, limit: asset.bytes)
                defer { removeDownload(temporary) }
                try verify(temporary, asset: asset)
                try files.moveItem(at: temporary, to: destination)
                verified[asset.sha256] = destination
            }
        }
        try manifestData.write(to: staging.appendingPathComponent("frontend-update.json"), options: .atomic)
        try JSONEncoder().encode(info).write(to: staging.appendingPathComponent("build-info.json"), options: .atomic)
        try Task.checkCancellation()
        if files.fileExists(atPath: target.path) {
            try files.removeItem(at: target)
        }
        try files.moveItem(at: staging, to: target)
        return Snapshot(root: target, info: info, manifest: manifest)
    }

    private func loadSnapshot(_ root: URL) throws -> Snapshot {
        let info = try JSONDecoder().decode(
            BuildInfo.self, from: read(root.appendingPathComponent("build-info.json"), limit: 65_536)
        )
        try validate(info)
        let manifest = try decodeManifest(
            read(root.appendingPathComponent(info.update.manifest), limit: info.update.bytes), info: info
        )
        for path in Self.requiredPaths {
            let values = try root.appendingPathComponent(path).resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey])
            guard values.isRegularFile == true, values.isSymbolicLink != true else {
                throw AlignmentError(message: "The frontend snapshot is missing \(path).")
            }
        }
        return Snapshot(root: root, info: info, manifest: manifest)
    }

    private func savedSnapshot(_ identity: String) throws -> Snapshot {
        let snapshot = try loadSnapshot(storage.appendingPathComponent(identity))
        guard snapshot.info.update.sha256 == identity else {
            throw AlignmentError(message: "The saved frontend identity is invalid.")
        }
        for asset in snapshot.manifest.files {
            try verify(snapshot.root.appendingPathComponent(asset.path), asset: asset)
        }
        return snapshot
    }

    private func validate(_ info: BuildInfo) throws {
        guard isHash(info.revision, length: 40),
              !info.version.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              !info.builtAt.isEmpty, info.update.manifest == "frontend-update.json",
              isHash(info.update.sha256), info.update.bytes > 0, info.update.bytes <= 8_388_608 else {
            throw AlignmentError(message: "The frontend build metadata is invalid.")
        }
    }

    private func decodeManifest(_ data: Data, info: BuildInfo) throws -> Manifest {
        guard data.count == info.update.bytes, digest(data) == info.update.sha256 else {
            throw AlignmentError(message: "The frontend manifest failed integrity verification.")
        }
        let manifest = try JSONDecoder().decode(Manifest.self, from: data)
        guard manifest.revision == info.revision, manifest.version == info.version,
              !manifest.files.isEmpty, manifest.files.count <= 10_000 else {
            throw AlignmentError(message: "The frontend manifest does not match this build.")
        }
        var paths = Set<String>()
        var sizes: [String: Int] = [:]
        var total = 0
        for asset in manifest.files {
            let components = asset.path.components(separatedBy: "/")
            let canonical = asset.path.precomposedStringWithCanonicalMapping.lowercased()
            guard !components.contains(where: { $0.isEmpty || $0 == "." || $0 == ".." }),
                  !asset.path.contains("\\"),
                  !asset.path.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
                  asset.path.utf8.count <= 4096,
                  canonical != "build-info.json", canonical != "frontend-update.json",
                  paths.insert(canonical).inserted, isHash(asset.sha256),
                  sizes[asset.sha256].map({ $0 == asset.bytes }) ?? true,
                  asset.bytes >= 0, asset.bytes <= 1_000_000_000 - total else {
                throw AlignmentError(message: "The frontend manifest contains an invalid asset.")
            }
            sizes[asset.sha256] = asset.bytes
            total += asset.bytes
        }
        guard Self.requiredPaths.isSubset(of: Set(manifest.files.map(\.path))) else {
            throw AlignmentError(message: "The frontend manifest is missing required application files.")
        }
        return manifest
    }

    private func read(_ url: URL, limit: Int) throws -> Data {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true,
              let size = values.fileSize, size <= limit else {
            throw AlignmentError(message: "A frontend file has an invalid type or size.")
        }
        return try Data(contentsOf: url)
    }

    private func verify(_ url: URL, asset: Asset) throws {
        let values = try url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey])
        guard values.isRegularFile == true, values.isSymbolicLink != true, values.fileSize == asset.bytes else {
            throw AlignmentError(message: "Frontend asset \(asset.path) has an invalid type or size.")
        }
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 1_048_576), !chunk.isEmpty {
            hasher.update(data: chunk)
        }
        guard hasher.finalize().map({ String(format: "%02x", $0) }).joined() == asset.sha256 else {
            throw AlignmentError(message: "Frontend asset \(asset.path) failed integrity verification.")
        }
    }

    private func isHash(_ value: String, length: Int = 64) -> Bool {
        value.utf8.count == length && value.utf8.allSatisfy { (48...57).contains($0) || (97...102).contains($0) }
    }

    private func digest(_ data: Data) -> String {
        SHA256.hash(data: data).map { String(format: "%02x", $0) }.joined()
    }

    private func downloadData(
        _ path: String,
        from source: URL,
        session: URLSession,
        trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?,
        limit: Int
    ) async throws -> Data {
        let file = try await download(path, from: source, session: session, trust: trust, limit: limit)
        defer { removeDownload(file) }
        return try read(file, limit: limit)
    }

    private func download(
        _ path: String,
        from source: URL,
        session: URLSession,
        trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?,
        limit: Int
    ) async throws -> URL {
        var request = URLRequest(
            url: source.appendingPathComponent(path),
            cachePolicy: .reloadIgnoringLocalAndRemoteCacheData
        )
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        let delegate = FrontendAlignmentDownloadDelegate(source: source, limit: limit, trust: trust)
        let (file, response) = try await session.download(for: request, delegate: delegate)
        do {
            guard let response = response as? HTTPURLResponse, response.statusCode == 200,
                  let url = response.url, delegate.allows(url) else {
                throw AlignmentError(message: "Frontend asset \(path) returned HTTP \((response as? HTTPURLResponse)?.statusCode ?? 0).")
            }
            guard (try file.resourceValues(forKeys: [.fileSizeKey])).fileSize.map({ $0 <= limit }) == true else {
                throw AlignmentError(message: "Frontend asset \(path) exceeded its expected size.")
            }
            return file
        } catch {
            removeDownload(file)
            throw error
        }
    }

    private func removeDownload(_ file: URL) {
        guard files.fileExists(atPath: file.path) else { return }
        try? files.removeItem(at: file)
    }

    private func deadline<T: Sendable>(
        seconds: UInt64, operation: @escaping @Sendable () async throws -> T
    ) async throws -> T {
        try await withThrowingTaskGroup(of: T.self) { group in
            group.addTask(operation: operation)
            group.addTask {
                try await Task.sleep(nanoseconds: seconds * 1_000_000_000)
                throw URLError(.timedOut)
            }
            defer { group.cancelAll() }
            guard let result = try await group.next() else { throw CancellationError() }
            return result
        }
    }
}

private final class FrontendAlignmentDownloadDelegate: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    private let source: URL
    private let sourcePrefix: String
    private let limit: Int
    private let trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?

    init(
        source: URL,
        limit: Int,
        trust: (@Sendable (URLAuthenticationChallenge) -> (URLSession.AuthChallengeDisposition, URLCredential?)?)?
    ) {
        self.source = source
        self.sourcePrefix = source.path.hasSuffix("/") ? source.path : source.path + "/"
        self.limit = limit
        self.trust = trust
    }

    func allows(_ url: URL) -> Bool {
        url.scheme == source.scheme && url.host == source.host && url.port == source.port
            && url.path.hasPrefix(sourcePrefix) && url.user == nil && url.password == nil
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping (URLRequest?) -> Void) {
        completionHandler(request.url.map(allows) == true ? request : nil)
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if let decision = trust?(challenge) {
            completionHandler(decision.0, decision.1)
            return
        }
        completionHandler(.performDefaultHandling, nil)
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask,
                    didWriteData bytesWritten: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesWritten > Int64(limit) || totalBytesExpectedToWrite > Int64(limit) {
            downloadTask.cancel()
        }
    }

    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}
}
