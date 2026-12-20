import AppKit
import AVFoundation
import CoreGraphics
import CoreImage
import CoreMedia
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import WebKit

private final class ScreenCaptureStreamSink: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let onAudio: ((CMSampleBuffer) -> Void)?
    private let onVideo: ((CMSampleBuffer) -> Void)?
    private let onStopped: (Error?) -> Void

    init(
        onAudio: ((CMSampleBuffer) -> Void)? = nil,
        onVideo: ((CMSampleBuffer) -> Void)? = nil,
        onStopped: @escaping (Error?) -> Void
    ) {
        self.onAudio = onAudio
        self.onVideo = onVideo
        self.onStopped = onStopped
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard CMSampleBufferIsValid(sampleBuffer) else { return }
        switch type {
        case .audio:
            onAudio?(sampleBuffer)
        case .screen:
            onVideo?(sampleBuffer)
        case .microphone:
            break
        @unknown default:
            break
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        onStopped(error)
    }
}

private final class AudioResamplingAccumulator: @unchecked Sendable {
    private let lock = NSLock()
    private let targetSampleRate = 24_000
    private let targetChunkSamples = 960 // 40 ms at 24 kHz
    private var pending: [Int16] = []

    func reset() {
        lock.lock()
        pending.removeAll(keepingCapacity: false)
        lock.unlock()
    }

    func ingest(_ sampleBuffer: CMSampleBuffer) -> [String] {
        guard let formatDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(formatDesc) else {
            return []
        }
        let asbd = asbdPtr.pointee
        let sampleRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 48_000
        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let bitsPerChannel = Int(asbd.mBitsPerChannel)

        var blockBuffer: CMBlockBuffer?
        var listSizeNeeded = 0
        CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: &listSizeNeeded,
            bufferListOut: nil,
            bufferListSize: 0,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: 0,
            blockBufferOut: nil
        )
        guard listSizeNeeded > 0 else { return [] }

        let rawList = UnsafeMutableRawPointer.allocate(
            byteCount: listSizeNeeded,
            alignment: MemoryLayout<AudioBufferList>.alignment
        )
        defer { rawList.deallocate() }
        let ablPtr = rawList.bindMemory(to: AudioBufferList.self, capacity: 1)

        let status = CMSampleBufferGetAudioBufferListWithRetainedBlockBuffer(
            sampleBuffer,
            bufferListSizeNeededOut: nil,
            bufferListOut: ablPtr,
            bufferListSize: listSizeNeeded,
            blockBufferAllocator: nil,
            blockBufferMemoryAllocator: nil,
            flags: UInt32(kCMSampleBufferFlag_AudioBufferList_Assure16ByteAlignment),
            blockBufferOut: &blockBuffer
        )
        guard status == noErr else { return [] }

        let buffers = UnsafeMutableAudioBufferListPointer(ablPtr)
        guard let firstBuf = buffers.first, let firstData = firstBuf.mData, firstBuf.mDataByteSize > 0 else {
            return []
        }

        var mono: [Float] = []
        if isFloat && bitsPerChannel == 32 {
            if isNonInterleaved {
                let frameCount = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
                mono = [Float](repeating: 0, count: frameCount)
                let bufCount = buffers.count
                let scale = 1.0 / Float(max(1, bufCount))
                for buf in buffers {
                    guard let data = buf.mData else { continue }
                    let ptr = data.assumingMemoryBound(to: Float.self)
                    let count = min(frameCount, Int(buf.mDataByteSize) / MemoryLayout<Float>.size)
                    for i in 0..<count {
                        mono[i] += ptr[i] * scale
                    }
                }
            } else {
                let totalFloats = Int(firstBuf.mDataByteSize) / MemoryLayout<Float>.size
                let frameCount = totalFloats / channels
                mono = [Float](repeating: 0, count: frameCount)
                let ptr = firstData.assumingMemoryBound(to: Float.self)
                let scale = 1.0 / Float(channels)
                for f in 0..<frameCount {
                    var sum: Float = 0
                    let base = f * channels
                    for c in 0..<channels {
                        sum += ptr[base + c]
                    }
                    mono[f] = sum * scale
                }
            }
        } else if !isFloat && bitsPerChannel == 16 {
            let totalSamples = Int(firstBuf.mDataByteSize) / MemoryLayout<Int16>.size
            let frameCount = isNonInterleaved ? totalSamples : (totalSamples / channels)
            mono = [Float](repeating: 0, count: frameCount)
            let ptr = firstData.assumingMemoryBound(to: Int16.self)
            if isNonInterleaved {
                for f in 0..<frameCount {
                    mono[f] = Float(ptr[f]) / 32768.0
                }
            } else {
                let scale = 1.0 / (Float(channels) * 32768.0)
                for f in 0..<frameCount {
                    var sum: Float = 0
                    let base = f * channels
                    for c in 0..<channels {
                        sum += Float(ptr[base + c])
                    }
                    mono[f] = sum * scale
                }
            }
        } else {
            return []
        }

        guard !mono.isEmpty else { return [] }

        let ratio = sampleRate / Double(targetSampleRate)
        let outCount = max(1, Int((Double(mono.count) / ratio).rounded()))
        var converted = [Int16](repeating: 0, count: outCount)
        for i in 0..<outCount {
            let pos = Double(i) * ratio
            let left = min(mono.count - 1, max(0, Int(pos)))
            let right = min(mono.count - 1, left + 1)
            let frac = Float(pos - Double(left))
            let sample = max(-1.0, min(1.0, mono[left] * (1.0 - frac) + mono[right] * frac))
            converted[i] = sample < 0
                ? Int16(max(-32768, Int((sample * 32768.0).rounded())))
                : Int16(min(32767, Int((sample * 32767.0).rounded())))
        }

        var encodedChunks: [String] = []
        lock.lock()
        pending.append(contentsOf: converted)
        while pending.count >= targetChunkSamples {
            let slice = Array(pending.prefix(targetChunkSamples))
            pending.removeFirst(targetChunkSamples)
            var bytes = [UInt8](repeating: 0, count: slice.count * 2)
            for i in 0..<slice.count {
                let u = UInt16(bitPattern: slice[i])
                bytes[i * 2] = UInt8(u & 0xff)
                bytes[i * 2 + 1] = UInt8((u >> 8) & 0xff)
            }
            encodedChunks.append(Data(bytes).base64EncodedString())
        }
        if pending.count > targetSampleRate {
            pending.removeFirst(pending.count - targetChunkSamples)
        }
        lock.unlock()
        return encodedChunks
    }
}

private final class ScreenFrameEncoder: @unchecked Sendable {
    private let ciContext = CIContext(options: [.useSoftwareRenderer: false])
    private let lock = NSLock()
    private var lastEncodedAt: TimeInterval = 0
    private let minIntervalSeconds: TimeInterval = 0.45

    func encode(_ sampleBuffer: CMSampleBuffer) -> (base64: String, width: Int, height: Int)? {
        guard let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
            return nil
        }
        let now = CFAbsoluteTimeGetCurrent()
        lock.lock()
        if now - lastEncodedAt < minIntervalSeconds {
            lock.unlock()
            return nil
        }
        lastEncodedAt = now
        lock.unlock()

        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        guard width > 0, height > 0 else { return nil }

        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        guard let cgImage = ciContext.createCGImage(ciImage, from: CGRect(x: 0, y: 0, width: width, height: height)) else {
            return nil
        }
        let data = NSMutableData()
        guard let destination = CGImageDestinationCreateWithData(
            data,
            UTType.jpeg.identifier as CFString,
            1,
            nil
        ) else {
            return nil
        }
        let options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.72]
        CGImageDestinationAddImage(destination, cgImage, options as CFDictionary)
        guard CGImageDestinationFinalize(destination) else { return nil }
        return ((data as Data).base64EncodedString(), width, height)
    }
}

@MainActor
final class NativeLiveVoiceMedia: NSObject, WKScriptMessageHandlerWithReply {
    static let handlerName = "clankyLiveVoiceMedia"
    private static let allowedPrefixes = ["/api", "/local", "/collaboration"]

    private let origin: URL
    private weak var webView: WKWebView?

    private let audioQueue = DispatchQueue(label: "dev.clanky.live-voice.app-audio", qos: .userInteractive)
    private let videoQueue = DispatchQueue(label: "dev.clanky.live-voice.screen-video", qos: .userInitiated)
    private let audioAccumulator = AudioResamplingAccumulator()
    private let frameEncoder = ScreenFrameEncoder()

    private var audioStream: SCStream?
    private var audioSink: ScreenCaptureStreamSink?
    private var activeAudioPid: pid_t?
    private var activeAudioAppName: String?
    private var audioGeneration: UInt64 = 0

    private var screenStream: SCStream?
    private var screenSink: ScreenCaptureStreamSink?
    private var activeScreenLabel: String?
    private var activeScreenWindowId: CGWindowID?
    private var activeScreenWindowAppPid: pid_t?
    private var windowWatchTimer: Timer?
    private var screenGeneration: UInt64 = 0

    private var appIconCache: [String: String] = [:]
    private var appTerminateObserver: NSObjectProtocol?
    private var willTerminateObserver: NSObjectProtocol?

    init(origin: URL) {
        self.origin = origin
        super.init()
        appTerminateObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didTerminateApplicationNotification,
            object: nil,
            queue: .main
        ) { [weak self] notification in
            guard let app = notification.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication else {
                return
            }
            let pid = app.processIdentifier
            Task { @MainActor [weak self] in
                await self?.handleApplicationTerminated(pid: pid)
            }
        }
        willTerminateObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.willTerminateNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.stopAll()
            }
        }
    }

    deinit {
        windowWatchTimer?.invalidate()
        if let appTerminateObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(appTerminateObserver)
        }
        if let willTerminateObserver {
            NotificationCenter.default.removeObserver(willTerminateObserver)
        }
    }

    func install(in controller: WKUserContentController) {
        controller.addScriptMessageHandler(self, contentWorld: .page, name: Self.handlerName)
        controller.addUserScript(WKUserScript(source: """
        (function() {
          const audioListeners = new Set();
          const frameListeners = new Set();
          const endedListeners = new Set();
          const invoke = (action, payload) =>
            window.webkit.messageHandlers.clankyLiveVoiceMedia.postMessage({ action, payload: payload ?? null });

          window.__clankyNativeLiveVoiceMediaDispatch = {
            appAudio(sampleRate, pcmBase64) {
              for (const fn of audioListeners) {
                try { fn(sampleRate, pcmBase64); } catch {}
              }
            },
            screenFrame(jpegBase64, width, height) {
              for (const fn of frameListeners) {
                try { fn(jpegBase64, width, height); } catch {}
              }
            },
            sourceEnded(kind, reason) {
              for (const fn of endedListeners) {
                try { fn({ kind, reason }); } catch {}
              }
            },
          };

          window.clankyNativeLiveVoiceMedia = {
            version: 1,
            getPermission: () => invoke("getPermission"),
            requestPermission: () => invoke("requestPermission"),
            openScreenRecordingSettings: () => invoke("openScreenRecordingSettings"),
            listSources: () => invoke("listSources"),
            startAppAudio: (pid) => invoke("startAppAudio", { pid }),
            stopAppAudio: () => invoke("stopAppAudio"),
            startScreenShare: (target) => invoke("startScreenShare", target),
            stopScreenShare: () => invoke("stopScreenShare"),
            stopAll: () => invoke("stopAll"),
            onAppAudioPcm(listener) {
              audioListeners.add(listener);
              return () => { audioListeners.delete(listener); };
            },
            onScreenFrame(listener) {
              frameListeners.add(listener);
              return () => { frameListeners.delete(listener); };
            },
            onSourceEnded(listener) {
              endedListeners.add(listener);
              return () => { endedListeners.delete(listener); };
            },
          };
        })();
        """, injectionTime: .atDocumentStart, forMainFrameOnly: true))
    }

    func connect(to webView: WKWebView) {
        self.webView = webView
    }

    func stopAllSync() {
        audioGeneration &+= 1
        screenGeneration &+= 1
        Task { @MainActor [weak self] in
            await self?.stopAll()
        }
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
            replyHandler(nil, "Live Voice native media requires the bundled client.")
            return
        }
        guard let body = message.body as? [String: Any],
              let action = body["action"] as? String else {
            replyHandler(nil, "Invalid Live Voice media request.")
            return
        }
        let payload = body["payload"] as? [String: Any]

        Task { @MainActor [weak self] in
            guard let self else {
                replyHandler(nil, "Live Voice media bridge is unavailable.")
                return
            }
            do {
                let result = try await self.handle(action: action, payload: payload)
                replyHandler(result, nil)
            } catch {
                replyHandler(nil, error.localizedDescription)
            }
        }
    }

    private func handle(action: String, payload: [String: Any]?) async throws -> Any {
        switch action {
        case "getPermission":
            return [
                "granted": CGPreflightScreenCaptureAccess(),
                "canRequest": true,
            ]
        case "requestPermission":
            let granted = CGRequestScreenCaptureAccess()
            return ["granted": granted || CGPreflightScreenCaptureAccess()]
        case "openScreenRecordingSettings":
            if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
                NSWorkspace.shared.open(url)
            }
            return NSNull()
        case "listSources":
            return try await listSources()
        case "startAppAudio":
            guard let rawPid = payload?["pid"] as? NSNumber else {
                throw NSError(domain: "NativeLiveVoiceMedia", code: 1, userInfo: [
                    NSLocalizedDescriptionKey: "Select an application to capture audio from.",
                ])
            }
            return try await startAppAudio(pid: pid_t(rawPid.int32Value))
        case "stopAppAudio":
            await stopAppAudio()
            return NSNull()
        case "startScreenShare":
            guard let payload, let kind = payload["kind"] as? String else {
                throw NSError(domain: "NativeLiveVoiceMedia", code: 2, userInfo: [
                    NSLocalizedDescriptionKey: "Select a display or window to share.",
                ])
            }
            if kind == "display", let rawId = payload["displayId"] as? NSNumber {
                return try await startDisplayShare(displayId: CGDirectDisplayID(rawId.uint32Value))
            }
            if kind == "window", let rawId = payload["windowId"] as? NSNumber {
                return try await startWindowShare(windowId: CGWindowID(rawId.uint32Value))
            }
            throw NSError(domain: "NativeLiveVoiceMedia", code: 3, userInfo: [
                NSLocalizedDescriptionKey: "Unsupported screen share target.",
            ])
        case "stopScreenShare":
            await stopScreenShare()
            return NSNull()
        case "stopAll":
            await stopAll()
            return NSNull()
        default:
            throw NSError(domain: "NativeLiveVoiceMedia", code: 4, userInfo: [
                NSLocalizedDescriptionKey: "Unsupported Live Voice media action.",
            ])
        }
    }

    private func displayName(for displayID: CGDirectDisplayID, index: Int) -> String {
        for screen in NSScreen.screens {
            if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber,
               CGDirectDisplayID(num.uint32Value) == displayID {
                let localized = screen.localizedName.trimmingCharacters(in: .whitespacesAndNewlines)
                if !localized.isEmpty {
                    return localized
                }
            }
        }
        return "Display \(index + 1)"
    }

    private static let excludedSystemBundleIds: Set<String> = [
        "com.apple.dock",
        "com.apple.WindowManager",
        "com.apple.controlcenter",
        "com.apple.notificationcenterui",
        "com.apple.Spotlight",
        "com.apple.systemuiserver",
        "com.apple.loginwindow",
        "com.apple.screencaptureui",
        "com.apple.Siri",
        "com.apple.TextInputMenuAgent",
        "com.apple.AccessibilityVisualsAgent",
    ]

    private func iconDataUrl(for pid: pid_t, bundleId: String) -> String? {
        let cacheKey = bundleId.isEmpty ? "pid:\(pid)" : bundleId
        if let cached = appIconCache[cacheKey] {
            return cached
        }
        guard let icon = NSRunningApplication(processIdentifier: pid)?.icon else {
            return nil
        }
        let targetSize = 32
        var rect = NSRect(x: 0, y: 0, width: targetSize, height: targetSize)
        guard let cgImage = icon.cgImage(forProposedRect: &rect, context: nil, hints: nil) else {
            return nil
        }
        guard let rep = NSBitmapImageRep(
            bitmapDataPlanes: nil,
            pixelsWide: targetSize,
            pixelsHigh: targetSize,
            bitsPerSample: 8,
            samplesPerPixel: 4,
            hasAlpha: true,
            isPlanar: false,
            colorSpaceName: .deviceRGB,
            bytesPerRow: 0,
            bitsPerPixel: 0
        ) else {
            return nil
        }
        rep.size = NSSize(width: targetSize, height: targetSize)
        NSGraphicsContext.saveGraphicsState()
        if let ctx = NSGraphicsContext(bitmapImageRep: rep) {
            NSGraphicsContext.current = ctx
            ctx.imageInterpolation = .high
            ctx.cgContext.draw(cgImage, in: CGRect(x: 0, y: 0, width: targetSize, height: targetSize))
        }
        NSGraphicsContext.restoreGraphicsState()
        guard let pngData = rep.representation(using: .png, properties: [:]) else {
            return nil
        }
        let dataUrl = "data:image/png;base64,\(pngData.base64EncodedString())"
        if appIconCache.count >= 64 {
            appIconCache.removeAll(keepingCapacity: true)
        }
        appIconCache[cacheKey] = dataUrl
        return dataUrl
    }

    private func listSources() async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else {
            return [
                "permission": "denied",
                "apps": [],
                "displays": [],
                "windows": [],
            ]
        }

        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        let ownPid = NSRunningApplication.current.processIdentifier
        let regularPids = Set(
            NSWorkspace.shared.runningApplications
                .filter { $0.activationPolicy == .regular }
                .map(\.processIdentifier)
        )
        let windowPids = Set(
            content.windows
                .filter { $0.isOnScreen && $0.windowLayer == 0 && $0.frame.width >= 180 && $0.frame.height >= 120 }
                .compactMap { $0.owningApplication?.processID }
        )

        var seenAppPids = Set<pid_t>()
        let apps: [[String: Any]] = content.applications
            .filter { app in
                guard app.processID != ownPid else { return false }
                guard !Self.excludedSystemBundleIds.contains(app.bundleIdentifier) else { return false }
                let name = app.applicationName.trimmingCharacters(in: .whitespacesAndNewlines)
                guard !name.isEmpty else { return false }
                guard regularPids.contains(app.processID) || windowPids.contains(app.processID) else {
                    return false
                }
                return seenAppPids.insert(app.processID).inserted
            }
            .sorted { $0.applicationName.localizedCaseInsensitiveCompare($1.applicationName) == .orderedAscending }
            .map { app in
                var item: [String: Any] = [
                    "pid": Int(app.processID),
                    "bundleId": app.bundleIdentifier,
                    "name": app.applicationName.trimmingCharacters(in: .whitespacesAndNewlines),
                ]
                if let icon = iconDataUrl(for: app.processID, bundleId: app.bundleIdentifier) {
                    item["iconDataUrl"] = icon
                }
                return item
            }

        let displays: [[String: Any]] = content.displays.enumerated().map { index, display in
            [
                "id": Int(display.displayID),
                "name": displayName(for: display.displayID, index: index),
                "width": display.width,
                "height": display.height,
            ]
        }

        let windows: [[String: Any]] = content.windows
            .filter { window in
                guard window.isOnScreen && window.windowLayer == 0 else { return false }
                guard window.frame.width >= 180 && window.frame.height >= 120 else { return false }
                guard let owner = window.owningApplication, owner.processID != ownPid else { return false }
                guard !Self.excludedSystemBundleIds.contains(owner.bundleIdentifier) else { return false }
                guard regularPids.contains(owner.processID) else { return false }
                let title = (window.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                let appName = owner.applicationName.trimmingCharacters(in: .whitespacesAndNewlines)
                return !title.isEmpty && !appName.isEmpty
            }
            .sorted { left, right in
                let leftApp = left.owningApplication?.applicationName ?? ""
                let rightApp = right.owningApplication?.applicationName ?? ""
                let cmp = leftApp.localizedCaseInsensitiveCompare(rightApp)
                if cmp != .orderedSame { return cmp == .orderedAscending }
                return (left.title ?? "").localizedCaseInsensitiveCompare(right.title ?? "") == .orderedAscending
            }
            .map { window in
                let owner = window.owningApplication!
                var item: [String: Any] = [
                    "id": Int(window.windowID),
                    "title": (window.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines),
                    "appName": owner.applicationName.trimmingCharacters(in: .whitespacesAndNewlines),
                    "bundleId": owner.bundleIdentifier,
                    "pid": Int(owner.processID),
                    "width": Int(window.frame.width.rounded()),
                    "height": Int(window.frame.height.rounded()),
                ]
                if let icon = iconDataUrl(for: owner.processID, bundleId: owner.bundleIdentifier) {
                    item["iconDataUrl"] = icon
                }
                return item
            }

        return [
            "permission": "granted",
            "apps": apps,
            "displays": displays,
            "windows": windows,
        ]
    }

    private func startAppAudio(pid: pid_t) async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 10, userInfo: [
                NSLocalizedDescriptionKey: "Screen & System Audio Recording permission is required.",
            ])
        }
        guard pid != NSRunningApplication.current.processIdentifier else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 11, userInfo: [
                NSLocalizedDescriptionKey: "Clanky cannot capture its own audio.",
            ])
        }

        await stopAppAudio()
        audioGeneration &+= 1
        let gen = audioGeneration

        let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
        guard gen == audioGeneration else {
            throw CancellationError()
        }
        guard let display = content.displays.first else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 12, userInfo: [
                NSLocalizedDescriptionKey: "No active display is available for audio capture.",
            ])
        }
        guard let targetApp = content.applications.first(where: { $0.processID == pid }) else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 13, userInfo: [
                NSLocalizedDescriptionKey: "The selected application is no longer running.",
            ])
        }

        let filter = SCContentFilter(display: display, including: [targetApp], exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = 48_000
        config.channelCount = 1
        config.width = 64
        config.height = 64
        config.minimumFrameInterval = CMTime(value: 1, timescale: 1)

        audioAccumulator.reset()
        let accumulator = audioAccumulator
        let sink = ScreenCaptureStreamSink(
            onAudio: { [weak self] sampleBuffer in
                let chunks = accumulator.ingest(sampleBuffer)
                guard !chunks.isEmpty else { return }
                Task { @MainActor [weak self] in
                    guard let self, self.audioGeneration == gen else { return }
                    for chunk in chunks {
                        self.emitAppAudio(sampleRate: 24_000, pcmBase64: chunk)
                    }
                }
            },
            onStopped: { [weak self] error in
                Task { @MainActor [weak self] in
                    guard let self, self.audioGeneration == gen else { return }
                    await self.handleStreamStopped(kind: "appAudio", generation: gen, error: error)
                }
            }
        )

        let stream = SCStream(filter: filter, configuration: config, delegate: sink)
        try stream.addStreamOutput(sink, type: .audio, sampleHandlerQueue: audioQueue)
        try await stream.startCapture()

        guard gen == audioGeneration else {
            try? await stream.stopCapture()
            throw CancellationError()
        }

        audioStream = stream
        audioSink = sink
        activeAudioPid = pid
        activeAudioAppName = targetApp.applicationName.trimmingCharacters(in: .whitespacesAndNewlines)

        return [
            "active": true,
            "pid": Int(pid),
            "appName": activeAudioAppName ?? "App",
        ]
    }

    @discardableResult
    private func stopAppAudio(onlyIfGeneration expected: UInt64? = nil) async -> Bool {
        if let expected, audioGeneration != expected {
            return false
        }
        audioGeneration &+= 1
        let stoppedGen = audioGeneration
        let stream = audioStream
        audioStream = nil
        audioSink = nil
        activeAudioPid = nil
        activeAudioAppName = nil
        audioAccumulator.reset()
        if let stream {
            try? await stream.stopCapture()
        }
        return audioGeneration == stoppedGen
    }

    private func startDisplayShare(displayId: CGDirectDisplayID) async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 20, userInfo: [
                NSLocalizedDescriptionKey: "Screen & System Audio Recording permission is required.",
            ])
        }
        await stopScreenShare()
        screenGeneration &+= 1
        let gen = screenGeneration

        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard gen == screenGeneration else {
            throw CancellationError()
        }
        guard let index = content.displays.firstIndex(where: { $0.displayID == displayId }) else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 21, userInfo: [
                NSLocalizedDescriptionKey: "The selected display is no longer available.",
            ])
        }
        let display = content.displays[index]
        let label = displayName(for: display.displayID, index: index)
        let filter = SCContentFilter(display: display, excludingWindows: [])
        return try await startVideoStream(
            filter: filter,
            sourceWidth: display.width,
            sourceHeight: display.height,
            label: label,
            generation: gen
        )
    }

    private func startWindowShare(windowId: CGWindowID) async throws -> [String: Any] {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 22, userInfo: [
                NSLocalizedDescriptionKey: "Screen & System Audio Recording permission is required.",
            ])
        }
        await stopScreenShare()
        screenGeneration &+= 1
        let gen = screenGeneration

        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly: true)
        guard gen == screenGeneration else {
            throw CancellationError()
        }
        guard let window = content.windows.first(where: { $0.windowID == windowId }) else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 23, userInfo: [
                NSLocalizedDescriptionKey: "The selected window is no longer available.",
            ])
        }
        let appName = window.owningApplication?.applicationName.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let title = (window.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let rawLabel = appName.isEmpty ? title : (title.isEmpty ? appName : "\(appName) — \(title)")
        let label = String(rawLabel.prefix(120))
        let filter = SCContentFilter(desktopIndependentWindow: window)
        let result = try await startVideoStream(
            filter: filter,
            sourceWidth: max(320, Int(window.frame.width.rounded())),
            sourceHeight: max(200, Int(window.frame.height.rounded())),
            label: label,
            generation: gen
        )
        startWindowLivenessWatch(
            windowId: windowId,
            ownerPid: window.owningApplication?.processID,
            label: label,
            generation: gen
        )
        return result
    }

    private func startWindowLivenessWatch(
        windowId: CGWindowID,
        ownerPid: pid_t?,
        label: String,
        generation gen: UInt64
    ) {
        windowWatchTimer?.invalidate()
        activeScreenWindowId = windowId
        activeScreenWindowAppPid = ownerPid
        windowWatchTimer = Timer.scheduledTimer(withTimeInterval: 1.5, repeats: true) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, self.screenGeneration == gen, self.activeScreenWindowId == windowId else {
                    return
                }
                let info = CGWindowListCopyWindowInfo([.optionIncludingWindow], windowId) as? [[String: Any]]
                if info == nil || info!.isEmpty {
                    guard await self.stopScreenShare(onlyIfGeneration: gen) else { return }
                    self.emitSourceEnded(kind: "screen", reason: "\(label) closed.")
                }
            }
        }
    }

    private func startVideoStream(
        filter: SCContentFilter,
        sourceWidth: Int,
        sourceHeight: Int,
        label: String,
        generation gen: UInt64
    ) async throws -> [String: Any] {
        let maxWidth = 1600
        let scale = sourceWidth > maxWidth ? Double(maxWidth) / Double(sourceWidth) : 1.0
        let targetWidth = max(320, (Int((Double(sourceWidth) * scale).rounded()) / 2) * 2)
        let targetHeight = max(200, (Int((Double(sourceHeight) * scale).rounded()) / 2) * 2)

        let config = SCStreamConfiguration()
        config.capturesAudio = false
        config.showsCursor = true
        config.width = targetWidth
        config.height = targetHeight
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.minimumFrameInterval = CMTime(value: 1, timescale: 2) // 2 fps for sharp code/UI readability
        config.queueDepth = 3

        let encoder = frameEncoder
        let sink = ScreenCaptureStreamSink(
            onVideo: { [weak self] sampleBuffer in
                guard let encoded = encoder.encode(sampleBuffer) else { return }
                Task { @MainActor [weak self] in
                    guard let self, self.screenGeneration == gen else { return }
                    self.emitScreenFrame(base64: encoded.base64, width: encoded.width, height: encoded.height)
                }
            },
            onStopped: { [weak self] error in
                Task { @MainActor [weak self] in
                    guard let self, self.screenGeneration == gen else { return }
                    await self.handleStreamStopped(kind: "screen", generation: gen, error: error)
                }
            }
        )

        let stream = SCStream(filter: filter, configuration: config, delegate: sink)
        try stream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: videoQueue)
        try await stream.startCapture()

        guard gen == screenGeneration else {
            try? await stream.stopCapture()
            throw CancellationError()
        }

        screenStream = stream
        screenSink = sink
        activeScreenLabel = label

        return [
            "active": true,
            "label": label,
            "width": targetWidth,
            "height": targetHeight,
        ]
    }

    @discardableResult
    private func stopScreenShare(onlyIfGeneration expected: UInt64? = nil) async -> Bool {
        if let expected, screenGeneration != expected {
            return false
        }
        screenGeneration &+= 1
        let stoppedGen = screenGeneration
        windowWatchTimer?.invalidate()
        windowWatchTimer = nil
        activeScreenWindowId = nil
        activeScreenWindowAppPid = nil
        let stream = screenStream
        screenStream = nil
        screenSink = nil
        activeScreenLabel = nil
        if let stream {
            try? await stream.stopCapture()
        }
        return screenGeneration == stoppedGen
    }

    func stopAll() async {
        await stopAppAudio()
        await stopScreenShare()
    }

    private func handleApplicationTerminated(pid: pid_t) async {
        if activeAudioPid == pid {
            let gen = audioGeneration
            let name = activeAudioAppName ?? "Application"
            if await stopAppAudio(onlyIfGeneration: gen) {
                emitSourceEnded(kind: "appAudio", reason: "\(name) closed.")
            }
        }
        if activeScreenWindowAppPid == pid {
            let gen = screenGeneration
            let label = activeScreenLabel ?? "Shared window"
            if await stopScreenShare(onlyIfGeneration: gen) {
                emitSourceEnded(kind: "screen", reason: "\(label) closed.")
            }
        }
    }

    private func handleStreamStopped(kind: String, generation gen: UInt64, error: Error?) async {
        if kind == "appAudio" {
            guard audioStream != nil, await stopAppAudio(onlyIfGeneration: gen) else { return }
        } else {
            guard screenStream != nil, await stopScreenShare(onlyIfGeneration: gen) else { return }
        }
        let reason = error?.localizedDescription ?? "Capture ended."
        emitSourceEnded(kind: kind, reason: reason)
    }

    private func emitAppAudio(sampleRate: Int, pcmBase64: String) {
        guard let webView else { return }
        webView.evaluateJavaScript(
            "window.__clankyNativeLiveVoiceMediaDispatch?.appAudio(\(sampleRate), '\(pcmBase64)');",
            completionHandler: nil
        )
    }

    private func emitScreenFrame(base64: String, width: Int, height: Int) {
        guard let webView else { return }
        webView.evaluateJavaScript(
            "window.__clankyNativeLiveVoiceMediaDispatch?.screenFrame('\(base64)', \(width), \(height));",
            completionHandler: nil
        )
    }

    private func emitSourceEnded(kind: String, reason: String) {
        guard let webView,
              let kindJson = try? JSONSerialization.data(withJSONObject: [kind]),
              let reasonJson = try? JSONSerialization.data(withJSONObject: [reason]),
              let kindStr = String(data: kindJson, encoding: .utf8),
              let reasonStr = String(data: reasonJson, encoding: .utf8) else {
            return
        }
        webView.evaluateJavaScript(
            "window.__clankyNativeLiveVoiceMediaDispatch?.sourceEnded((\(kindStr))[0], (\(reasonStr))[0]);",
            completionHandler: nil
        )
    }
}
