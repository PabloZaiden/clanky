import AppKit
import AVFoundation
import CoreAudio
import CoreGraphics
import CoreImage
import CoreMedia
import Darwin
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers
import WebKit

private final class ScreenCaptureStreamSink: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let onVideo: ((CMSampleBuffer) -> Void)?
    private let onStopped: (Error?) -> Void

    init(
        onVideo: ((CMSampleBuffer) -> Void)? = nil,
        onStopped: @escaping (Error?) -> Void
    ) {
        self.onVideo = onVideo
        self.onStopped = onStopped
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard CMSampleBufferIsValid(sampleBuffer) else { return }
        switch type {
        case .screen:
            onVideo?(sampleBuffer)
        case .audio, .microphone:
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

    func ingest(buffers: [Data], asbd: AudioStreamBasicDescription) -> [String] {
        guard let firstBuf = buffers.first, !firstBuf.isEmpty else { return [] }

        let sampleRate = asbd.mSampleRate > 0 ? asbd.mSampleRate : 48_000
        let channels = max(1, Int(asbd.mChannelsPerFrame))
        let isFloat = (asbd.mFormatFlags & kAudioFormatFlagIsFloat) != 0
        let isNonInterleaved = (asbd.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
        let bitsPerChannel = Int(asbd.mBitsPerChannel)

        var mono: [Float] = []
        if isFloat && bitsPerChannel == 32 {
            if isNonInterleaved {
                let frameCount = firstBuf.count / MemoryLayout<Float>.size
                guard frameCount > 0 else { return [] }
                mono = [Float](repeating: 0, count: frameCount)
                let scale = 1.0 / Float(max(1, buffers.count))
                for buf in buffers {
                    buf.withUnsafeBytes { raw in
                        let samples = raw.bindMemory(to: Float.self)
                        let count = min(frameCount, samples.count)
                        for i in 0..<count {
                            let s = samples[i]
                            if s.isFinite { mono[i] += s * scale }
                        }
                    }
                }
            } else {
                let totalFloats = firstBuf.count / MemoryLayout<Float>.size
                let frameCount = totalFloats / channels
                guard frameCount > 0 else { return [] }
                mono = [Float](repeating: 0, count: frameCount)
                let scale = 1.0 / Float(channels)
                firstBuf.withUnsafeBytes { raw in
                    let samples = raw.bindMemory(to: Float.self)
                    for f in 0..<frameCount {
                        var sum: Float = 0
                        let base = f * channels
                        for c in 0..<channels {
                            let s = samples[base + c]
                            if s.isFinite { sum += s }
                        }
                        mono[f] = sum * scale
                    }
                }
            }
        } else if !isFloat && bitsPerChannel == 16 {
            if isNonInterleaved {
                let frameCount = firstBuf.count / MemoryLayout<Int16>.size
                guard frameCount > 0 else { return [] }
                mono = [Float](repeating: 0, count: frameCount)
                let scale = 1.0 / (Float(max(1, buffers.count)) * 32768.0)
                for buf in buffers {
                    buf.withUnsafeBytes { raw in
                        let samples = raw.bindMemory(to: Int16.self)
                        let count = min(frameCount, samples.count)
                        for i in 0..<count {
                            mono[i] += Float(samples[i]) * scale
                        }
                    }
                }
            } else {
                let totalSamples = firstBuf.count / MemoryLayout<Int16>.size
                let frameCount = totalSamples / channels
                guard frameCount > 0 else { return [] }
                mono = [Float](repeating: 0, count: frameCount)
                let scale = 1.0 / (Float(channels) * 32768.0)
                firstBuf.withUnsafeBytes { raw in
                    let samples = raw.bindMemory(to: Int16.self)
                    for f in 0..<frameCount {
                        var sum: Float = 0
                        let base = f * channels
                        for c in 0..<channels {
                            sum += Float(samples[base + c])
                        }
                        mono[f] = sum * scale
                    }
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
            let interpolated = mono[left] * (1.0 - frac) + mono[right] * frac
            let sample = interpolated.isFinite ? max(-1.0, min(1.0, interpolated)) : 0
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

private protocol SystemAudioCaptureController: AnyObject, Sendable {
    func stop()
}

@available(macOS 14.2, *)
private final class SystemAudioProcessTap: SystemAudioCaptureController, @unchecked Sendable {
    private typealias ResponsibilityGetPidFn = @convention(c) (pid_t) -> pid_t

    private static let responsibilityGetPid: ResponsibilityGetPidFn? = {
        // RTLD_DEFAULT is ((void *) -2) in Darwin <dlfcn.h>, which Swift does not import as a macro.
        guard let rtldDefault = UnsafeMutableRawPointer(bitPattern: -2),
              let sym = dlsym(rtldDefault, "responsibility_get_pid_responsible_for_pid") else {
            return nil
        }
        return unsafeBitCast(sym, to: ResponsibilityGetPidFn.self)
    }()

    private static let hostTickSeconds: Double = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        guard info.denom > 0 else { return 1e-9 }
        return (Double(info.numer) / Double(info.denom)) * 1e-9
    }()

    private static let standardSampleRates: [Double] = [
        8000, 11025, 12000, 16000, 22050, 24000,
        32000, 44100, 48000, 88200, 96000, 176400, 192000,
    ]

    private let controlQueue = DispatchQueue(label: "dev.clanky.live-voice.tap-control", qos: .userInitiated)
    private let audioQueue: DispatchQueue
    private let onBuffers: ([Data], AudioStreamBasicDescription) -> Void
    private let formatLock = NSLock()

    private var tapUUID = UUID()
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateDeviceID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private var processListListener: AudioObjectPropertyListenerBlock?
    private var defaultOutputListener: AudioObjectPropertyListenerBlock?
    private var tapFormatListener: AudioObjectPropertyListenerBlock?
    private var sampleRateListener: AudioObjectPropertyListenerBlock?
    private var exclusionRetryWorkItem: DispatchWorkItem?
    private var lastExcludedObjectIDs: [AudioObjectID] = []
    private var reportedStreamFormat = AudioStreamBasicDescription()
    private var inferredSampleRate: Double?
    private var pendingMeasuredRate: Double?
    private var rateWindowStartSec: Double?
    private var rateLastCallbackSec: Double?
    private var rateWindowFrames: Int = 0
    private var rateWindowCallbacks: Int = 0
    private var active = false

    private init(
        audioQueue: DispatchQueue,
        onBuffers: @escaping ([Data], AudioStreamBasicDescription) -> Void
    ) {
        self.audioQueue = audioQueue
        self.onBuffers = onBuffers
    }

    static func start(
        audioQueue: DispatchQueue,
        onBuffers: @escaping ([Data], AudioStreamBasicDescription) -> Void
    ) async throws -> SystemAudioProcessTap {
        try await withCheckedThrowingContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let tap = SystemAudioProcessTap(audioQueue: audioQueue, onBuffers: onBuffers)
                do {
                    try tap.startSync()
                    continuation.resume(returning: tap)
                } catch {
                    tap.stop()
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    private static func responsiblePid(for pid: pid_t) -> pid_t {
        guard let fn = responsibilityGetPid else { return -1 }
        return fn(pid)
    }

    private static func isDescendant(_ pid: pid_t, of ancestorPid: pid_t) -> Bool {
        var current = pid
        for _ in 0..<8 {
            if current <= 1 { return false }
            var info = proc_bsdinfo()
            let size = Int32(MemoryLayout<proc_bsdinfo>.stride)
            let result = proc_pidinfo(current, PROC_PIDTBSDINFO, 0, &info, size)
            guard result == size else { return false }
            let parent = pid_t(info.pbi_ppid)
            if parent == ancestorPid { return true }
            if parent <= 1 || parent == current { return false }
            current = parent
        }
        return false
    }

    private struct CoreAudioStatusError: Error {
        let status: OSStatus
    }

    private static func clankyProcessObjectIDs() -> Result<[AudioObjectID], CoreAudioStatusError> {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )

        var objects: [AudioObjectID] = []
        var lastStatus: OSStatus = noErr
        var readSucceeded = false

        // Retry briefly if the audio process list grows between the size query and data read.
        for _ in 0..<3 {
            var byteSize: UInt32 = 0
            let sizeStatus = AudioObjectGetPropertyDataSize(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                0,
                nil,
                &byteSize
            )
            guard sizeStatus == noErr else {
                lastStatus = sizeStatus
                continue
            }
            if byteSize == 0 {
                objects = []
                readSucceeded = true
                break
            }

            let count = Int(byteSize) / MemoryLayout<AudioObjectID>.size
            var buffer = [AudioObjectID](repeating: kAudioObjectUnknown, count: count)
            var actualSize = byteSize
            let dataStatus = AudioObjectGetPropertyData(
                AudioObjectID(kAudioObjectSystemObject),
                &address,
                0,
                nil,
                &actualSize,
                &buffer
            )
            if dataStatus == noErr {
                let actualCount = min(count, Int(actualSize) / MemoryLayout<AudioObjectID>.size)
                objects = Array(buffer.prefix(actualCount))
                readSucceeded = true
                break
            }
            lastStatus = dataStatus
        }

        guard readSucceeded else {
            return .failure(CoreAudioStatusError(status: lastStatus))
        }

        let myPid = ProcessInfo.processInfo.processIdentifier
        let selfResp = responsiblePid(for: myPid)
        var excluded: [AudioObjectID] = []

        for objID in objects {
            var pidAddr = AudioObjectPropertyAddress(
                mSelector: kAudioProcessPropertyPID,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            var pid: pid_t = 0
            var pidSize = UInt32(MemoryLayout<pid_t>.size)
            guard AudioObjectGetPropertyData(objID, &pidAddr, 0, nil, &pidSize, &pid) == noErr else {
                continue
            }

            if pid == myPid || isDescendant(pid, of: myPid) {
                excluded.append(objID)
                continue
            }

            let resp = responsiblePid(for: pid)
            if resp == myPid {
                excluded.append(objID)
                continue
            }

            // When launched outside an app bundle (e.g. from Xcode or a terminal),
            // exclude WebKit XPC helpers sharing Clanky's responsible host process
            // without excluding unrelated audio tools launched from the same shell.
            if selfResp > 1 && selfResp != myPid && resp == selfResp {
                var bundleAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioProcessPropertyBundleID,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                var cfBundleId: Unmanaged<CFString>?
                var bundleSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
                if AudioObjectGetPropertyData(objID, &bundleAddr, 0, nil, &bundleSize, &cfBundleId) == noErr,
                   let bundleId = cfBundleId?.takeRetainedValue() as String?,
                   bundleId.hasPrefix("com.apple.WebKit.") {
                    excluded.append(objID)
                }
            }
        }

        return .success(excluded.sorted())
    }

    private static let ioProcCallback: AudioDeviceIOProc = {
        _, inNow, inInputData, inInputTime, _, _, inClientData in
        guard let inClientData else { return noErr }
        let tap = Unmanaged<SystemAudioProcessTap>.fromOpaque(inClientData).takeUnretainedValue()
        tap.handleInputBufferList(inInputData, inputTime: inInputTime, nowTime: inNow)
        return noErr
    }

    private static func snapSampleRate(_ measured: Double) -> Double {
        for standard in standardSampleRates {
            if abs(measured - standard) / standard <= 0.03 {
                return standard
            }
        }
        return measured.rounded()
    }

    private func resetRateEstimatorLocked() {
        rateWindowStartSec = nil
        rateLastCallbackSec = nil
        rateWindowFrames = 0
        rateWindowCallbacks = 0
        pendingMeasuredRate = nil
    }

    private func resolveEffectiveFormatLocked(
        frameCount: Int,
        hostSeconds: Double
    ) -> AudioStreamBasicDescription {
        var asbd = reportedStreamFormat
        guard frameCount > 0, asbd.mSampleRate > 0 else {
            return asbd
        }

        if let startSec = rateWindowStartSec, let lastSec = rateLastCallbackSec {
            let callbackDelta = hostSeconds - lastSec
            if callbackDelta <= 0 || callbackDelta > 0.25 {
                rateWindowStartSec = hostSeconds
                rateLastCallbackSec = hostSeconds
                rateWindowFrames = 0
                rateWindowCallbacks = 0
                pendingMeasuredRate = nil
            } else {
                rateLastCallbackSec = hostSeconds
                rateWindowFrames += frameCount
                rateWindowCallbacks += 1

                let windowElapsed = hostSeconds - startSec
                if windowElapsed >= 0.20 && rateWindowCallbacks >= 4 {
                    let rawRate = Double(rateWindowFrames) / windowElapsed
                    rateWindowStartSec = hostSeconds
                    rateWindowFrames = 0
                    rateWindowCallbacks = 0

                    if rawRate >= 4000.0 && rawRate <= 384000.0 {
                        let candidateRate = Self.snapSampleRate(rawRate)
                        let currentRate = inferredSampleRate ?? asbd.mSampleRate
                        if abs(candidateRate - currentRate) / currentRate > 0.05 {
                            if let prev = pendingMeasuredRate,
                               abs(candidateRate - prev) / prev <= 0.05 {
                                if abs(candidateRate - asbd.mSampleRate) / asbd.mSampleRate <= 0.05 {
                                    inferredSampleRate = nil
                                } else {
                                    inferredSampleRate = candidateRate
                                }
                                pendingMeasuredRate = nil
                            } else {
                                pendingMeasuredRate = candidateRate
                            }
                        } else {
                            pendingMeasuredRate = nil
                        }
                    }
                }
            }
        } else {
            rateWindowStartSec = hostSeconds
            rateLastCallbackSec = hostSeconds
            rateWindowFrames = 0
            rateWindowCallbacks = 0
        }

        if let overrideRate = inferredSampleRate, overrideRate > 0 {
            asbd.mSampleRate = overrideRate
        }
        return asbd
    }

    private func handleInputBufferList(
        _ inputPtr: UnsafePointer<AudioBufferList>,
        inputTime: UnsafePointer<AudioTimeStamp>,
        nowTime: UnsafePointer<AudioTimeStamp>
    ) {
        let abl = UnsafeMutablePointer(mutating: inputPtr)
        let bufferList = UnsafeMutableAudioBufferListPointer(abl)
        var copies: [Data] = []
        copies.reserveCapacity(bufferList.count)
        for buf in bufferList {
            guard let mData = buf.mData, buf.mDataByteSize > 0 else { continue }
            copies.append(Data(bytes: mData, count: Int(buf.mDataByteSize)))
        }
        guard !copies.isEmpty else { return }

        let hostTicks: UInt64
        if inputTime.pointee.mFlags.contains(.hostTimeValid), inputTime.pointee.mHostTime > 0 {
            hostTicks = inputTime.pointee.mHostTime
        } else if nowTime.pointee.mFlags.contains(.hostTimeValid), nowTime.pointee.mHostTime > 0 {
            hostTicks = nowTime.pointee.mHostTime
        } else {
            hostTicks = mach_absolute_time()
        }
        let hostSeconds = Double(hostTicks) * Self.hostTickSeconds

        formatLock.lock()
        let bytesPerFrame = Int(reportedStreamFormat.mBytesPerFrame)
        let frameCount = bytesPerFrame > 0 ? copies[0].count / bytesPerFrame : 0
        let asbd = resolveEffectiveFormatLocked(frameCount: frameCount, hostSeconds: hostSeconds)
        formatLock.unlock()

        let callback = onBuffers
        audioQueue.async {
            callback(copies, asbd)
        }
    }

    private func readTapStreamFormat(tapObjectID: AudioObjectID) -> Result<AudioStreamBasicDescription, CoreAudioStatusError> {
        var formatAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var asbd = AudioStreamBasicDescription()
        var formatSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        let status = AudioObjectGetPropertyData(tapObjectID, &formatAddr, 0, nil, &formatSize, &asbd)
        guard status == noErr else {
            return .failure(CoreAudioStatusError(status: status))
        }
        return .success(asbd)
    }

    private func refreshStreamFormatOnControlQueue() {
        guard active, tapID != kAudioObjectUnknown else { return }
        guard case .success(let asbd) = readTapStreamFormat(tapObjectID: tapID),
              asbd.mSampleRate > 0,
              asbd.mBytesPerFrame > 0 else {
            return
        }

        formatLock.lock()
        let reportedRateChanged = abs(asbd.mSampleRate - reportedStreamFormat.mSampleRate) > 1.0
        reportedStreamFormat = asbd
        if reportedRateChanged {
            inferredSampleRate = nil
        }
        resetRateEstimatorLocked()
        formatLock.unlock()
    }

    private func startSync() throws {
        try controlQueue.sync {
            let initialExcluded: [AudioObjectID]
            switch Self.clankyProcessObjectIDs() {
            case .success(let excluded):
                initialExcluded = excluded
            case .failure(let error):
                throw Self.makeCoreAudioError(
                    step: "enumerate audio processes",
                    status: error.status
                )
            }
            let uuid = UUID()
            tapUUID = uuid

            let description = CATapDescription(monoGlobalTapButExcludeProcesses: initialExcluded)
            description.uuid = uuid
            description.muteBehavior = .unmuted
            description.isPrivate = true

            var createdTapID: AudioObjectID = kAudioObjectUnknown
            let tapStatus = AudioHardwareCreateProcessTap(description, &createdTapID)
            guard tapStatus == noErr, createdTapID != kAudioObjectUnknown else {
                throw Self.makeCoreAudioError(
                    step: "create system audio tap",
                    status: tapStatus
                )
            }
            tapID = createdTapID
            lastExcludedObjectIDs = initialExcluded

            let asbd: AudioStreamBasicDescription
            switch readTapStreamFormat(tapObjectID: createdTapID) {
            case .success(let format):
                asbd = format
            case .failure(let error):
                throw Self.makeCoreAudioError(
                    step: "read system audio format",
                    status: error.status
                )
            }
            formatLock.lock()
            reportedStreamFormat = asbd
            inferredSampleRate = nil
            resetRateEstimatorLocked()
            formatLock.unlock()

            let aggregateUID = "dev.clanky.live-voice.system-audio.\(uuid.uuidString)"
            let aggregateDesc: [String: Any] = [
                kAudioAggregateDeviceNameKey: "Clanky System Audio Tap",
                kAudioAggregateDeviceUIDKey: aggregateUID,
                kAudioAggregateDeviceIsPrivateKey: true,
                kAudioAggregateDeviceIsStackedKey: false,
                kAudioAggregateDeviceTapAutoStartKey: true,
                kAudioAggregateDeviceTapListKey: [
                    [
                        kAudioSubTapUIDKey: uuid.uuidString,
                        kAudioSubTapDriftCompensationKey: true,
                    ]
                ],
            ]

            var createdAggregateID: AudioObjectID = kAudioObjectUnknown
            let aggStatus = AudioHardwareCreateAggregateDevice(
                aggregateDesc as CFDictionary,
                &createdAggregateID
            )
            guard aggStatus == noErr, createdAggregateID != kAudioObjectUnknown else {
                throw Self.makeCoreAudioError(
                    step: "create system audio aggregate device",
                    status: aggStatus
                )
            }
            aggregateDeviceID = createdAggregateID

            var createdIOProcID: AudioDeviceIOProcID?
            let procStatus = AudioDeviceCreateIOProcID(
                createdAggregateID,
                Self.ioProcCallback,
                Unmanaged.passUnretained(self).toOpaque(),
                &createdIOProcID
            )
            guard procStatus == noErr, let createdIOProcID else {
                throw Self.makeCoreAudioError(
                    step: "attach system audio reader",
                    status: procStatus
                )
            }
            ioProcID = createdIOProcID

            let startStatus = AudioDeviceStart(createdAggregateID, createdIOProcID)
            guard startStatus == noErr else {
                throw Self.makeCoreAudioError(
                    step: "start system audio capture",
                    status: startStatus
                )
            }

            active = true

            var processListAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyProcessObjectList,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let procListener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                self?.refreshExcludedProcessesOnControlQueue()
            }
            if AudioObjectAddPropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &processListAddr,
                controlQueue,
                procListener
            ) == noErr {
                processListListener = procListener
            }

            var tapFormatAddr = AudioObjectPropertyAddress(
                mSelector: kAudioTapPropertyFormat,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let formatListener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                self?.refreshStreamFormatOnControlQueue()
            }
            if AudioObjectAddPropertyListenerBlock(
                createdTapID,
                &tapFormatAddr,
                controlQueue,
                formatListener
            ) == noErr {
                tapFormatListener = formatListener
            }

            var sampleRateAddr = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyNominalSampleRate,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let rateListener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                self?.refreshStreamFormatOnControlQueue()
            }
            if AudioObjectAddPropertyListenerBlock(
                createdAggregateID,
                &sampleRateAddr,
                controlQueue,
                rateListener
            ) == noErr {
                sampleRateListener = rateListener
            }

            var defaultOutputAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let outputListener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                self?.refreshStreamFormatOnControlQueue()
            }
            if AudioObjectAddPropertyListenerBlock(
                AudioObjectID(kAudioObjectSystemObject),
                &defaultOutputAddr,
                controlQueue,
                outputListener
            ) == noErr {
                defaultOutputListener = outputListener
            }

            // Re-check once immediately in case WebKit GPU registered while the tap was starting.
            refreshExcludedProcessesOnControlQueue()
        }
    }

    private func scheduleExclusionRefreshRetryOnControlQueue(nextAttempt: Int) {
        guard active, nextAttempt <= 4 else { return }
        exclusionRetryWorkItem?.cancel()
        let workItem = DispatchWorkItem { [weak self] in
            guard let self else { return }
            self.exclusionRetryWorkItem = nil
            self.refreshExcludedProcessesOnControlQueue(retryAttempt: nextAttempt)
        }
        exclusionRetryWorkItem = workItem
        controlQueue.asyncAfter(deadline: .now() + 0.15, execute: workItem)
    }

    private func refreshExcludedProcessesOnControlQueue(retryAttempt: Int = 0) {
        guard active, tapID != kAudioObjectUnknown else { return }
        exclusionRetryWorkItem?.cancel()
        exclusionRetryWorkItem = nil

        let nextExcluded: [AudioObjectID]
        switch Self.clankyProcessObjectIDs() {
        case .success(let excluded):
            nextExcluded = excluded
        case .failure:
            // Preserve the current exclusion set on enumeration failure and retry shortly.
            scheduleExclusionRefreshRetryOnControlQueue(nextAttempt: retryAttempt + 1)
            return
        }

        guard nextExcluded != lastExcludedObjectIDs else { return }

        let updated = CATapDescription(monoGlobalTapButExcludeProcesses: nextExcluded)
        updated.uuid = tapUUID
        updated.muteBehavior = .unmuted
        updated.isPrivate = true

        var descAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyDescription,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let status = withExtendedLifetime(updated) { () -> OSStatus in
            var descRef: Unmanaged<CATapDescription>? = Unmanaged.passUnretained(updated)
            return AudioObjectSetPropertyData(
                tapID,
                &descAddr,
                0,
                nil,
                UInt32(MemoryLayout<Unmanaged<CATapDescription>?>.size),
                &descRef
            )
        }
        if status == noErr {
            lastExcludedObjectIDs = nextExcluded
        } else {
            scheduleExclusionRefreshRetryOnControlQueue(nextAttempt: retryAttempt + 1)
        }
    }

    deinit {
        stop()
    }

    func stop() {
        controlQueue.sync {
            active = false
            exclusionRetryWorkItem?.cancel()
            exclusionRetryWorkItem = nil

            if let listener = processListListener {
                var processListAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioHardwarePropertyProcessObjectList,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(
                    AudioObjectID(kAudioObjectSystemObject),
                    &processListAddr,
                    controlQueue,
                    listener
                )
                processListListener = nil
            }
            if let listener = defaultOutputListener {
                var defaultOutputAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(
                    AudioObjectID(kAudioObjectSystemObject),
                    &defaultOutputAddr,
                    controlQueue,
                    listener
                )
                defaultOutputListener = nil
            }
            if tapID != kAudioObjectUnknown, let listener = tapFormatListener {
                var tapFormatAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioTapPropertyFormat,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(
                    tapID,
                    &tapFormatAddr,
                    controlQueue,
                    listener
                )
                tapFormatListener = nil
            }
            if aggregateDeviceID != kAudioObjectUnknown, let listener = sampleRateListener {
                var sampleRateAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioDevicePropertyNominalSampleRate,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                AudioObjectRemovePropertyListenerBlock(
                    aggregateDeviceID,
                    &sampleRateAddr,
                    controlQueue,
                    listener
                )
                sampleRateListener = nil
            }
            if aggregateDeviceID != kAudioObjectUnknown, let procID = ioProcID {
                AudioDeviceStop(aggregateDeviceID, procID)
                AudioDeviceDestroyIOProcID(aggregateDeviceID, procID)
                ioProcID = nil
            }
            if aggregateDeviceID != kAudioObjectUnknown {
                AudioHardwareDestroyAggregateDevice(aggregateDeviceID)
                aggregateDeviceID = kAudioObjectUnknown
            }
            if tapID != kAudioObjectUnknown {
                AudioHardwareDestroyProcessTap(tapID)
                tapID = kAudioObjectUnknown
            }
            lastExcludedObjectIDs.removeAll(keepingCapacity: false)
            formatLock.lock()
            inferredSampleRate = nil
            resetRateEstimatorLocked()
            formatLock.unlock()
        }
    }

    private static func makeCoreAudioError(step: String, status: OSStatus) -> NSError {
        NSError(
            domain: "NativeLiveVoiceMedia",
            code: Int(status),
            userInfo: [
                NSLocalizedDescriptionKey: "Could not \(step) (Core Audio error \(status)). Check System Audio Recording permission in System Settings → Privacy & Security → Screen & System Audio Recording.",
            ]
        )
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

    private let audioQueue = DispatchQueue(label: "dev.clanky.live-voice.system-audio", qos: .userInteractive)
    private let videoQueue = DispatchQueue(label: "dev.clanky.live-voice.screen-video", qos: .userInitiated)
    private let audioAccumulator = AudioResamplingAccumulator()
    private let frameEncoder = ScreenFrameEncoder()

    private var systemAudioTap: (any SystemAudioCaptureController)?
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
        let systemAudioSupported = ProcessInfo.processInfo.isOperatingSystemAtLeast(
            OperatingSystemVersion(majorVersion: 14, minorVersion: 2, patchVersion: 0)
        )
        controller.addScriptMessageHandler(self, contentWorld: .page, name: Self.handlerName)
        controller.addUserScript(WKUserScript(source: """
        (function() {
          const audioListeners = new Set();
          const frameListeners = new Set();
          const endedListeners = new Set();
          const invoke = (action, payload) =>
            window.webkit.messageHandlers.clankyLiveVoiceMedia.postMessage({ action, payload: payload ?? null });

          window.__clankyNativeLiveVoiceMediaDispatch = {
            systemAudio(sampleRate, pcmBase64) {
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
            systemAudioSupported: \(systemAudioSupported ? "true" : "false"),
            getPermission: () => invoke("getPermission"),
            requestPermission: () => invoke("requestPermission"),
            openScreenRecordingSettings: () => invoke("openScreenRecordingSettings"),
            listSources: () => invoke("listSources"),
            startSystemAudio: () => invoke("startSystemAudio"),
            stopSystemAudio: () => invoke("stopSystemAudio"),
            startScreenShare: (target) => invoke("startScreenShare", target),
            stopScreenShare: () => invoke("stopScreenShare"),
            stopAll: () => invoke("stopAll"),
            onSystemAudioPcm(listener) {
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
        if let tap = systemAudioTap {
            systemAudioTap = nil
            audioAccumulator.reset()
            DispatchQueue.global(qos: .userInitiated).async {
                tap.stop()
            }
        }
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
        case "startSystemAudio":
            return try await startSystemAudio()
        case "stopSystemAudio":
            await stopSystemAudio()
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
            "displays": displays,
            "windows": windows,
        ]
    }

    private func startSystemAudio() async throws -> [String: Any] {
        guard #available(macOS 14.2, *) else {
            throw NSError(domain: "NativeLiveVoiceMedia", code: 10, userInfo: [
                NSLocalizedDescriptionKey: "System audio capture requires macOS 14.2 or later.",
            ])
        }

        await stopSystemAudio()
        audioGeneration &+= 1
        let gen = audioGeneration

        audioAccumulator.reset()
        let accumulator = audioAccumulator

        let tap = try await SystemAudioProcessTap.start(
            audioQueue: audioQueue,
            onBuffers: { [weak self] buffers, asbd in
                let chunks = accumulator.ingest(buffers: buffers, asbd: asbd)
                guard !chunks.isEmpty else { return }
                Task { @MainActor [weak self] in
                    guard let self, self.audioGeneration == gen else { return }
                    for chunk in chunks {
                        self.emitSystemAudio(sampleRate: 24_000, pcmBase64: chunk)
                    }
                }
            }
        )

        guard gen == audioGeneration else {
            DispatchQueue.global(qos: .userInitiated).async {
                tap.stop()
            }
            throw CancellationError()
        }

        systemAudioTap = tap

        return [
            "active": true,
            "label": "System audio",
        ]
    }

    @discardableResult
    private func stopSystemAudio(onlyIfGeneration expected: UInt64? = nil) async -> Bool {
        if let expected, audioGeneration != expected {
            return false
        }
        audioGeneration &+= 1
        let stoppedGen = audioGeneration
        let tap = systemAudioTap
        systemAudioTap = nil
        audioAccumulator.reset()
        if let tap {
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                DispatchQueue.global(qos: .userInitiated).async {
                    tap.stop()
                    continuation.resume()
                }
            }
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
        await stopSystemAudio()
        await stopScreenShare()
    }

    private func handleApplicationTerminated(pid: pid_t) async {
        if activeScreenWindowAppPid == pid {
            let gen = screenGeneration
            let label = activeScreenLabel ?? "Shared window"
            if await stopScreenShare(onlyIfGeneration: gen) {
                emitSourceEnded(kind: "screen", reason: "\(label) closed.")
            }
        }
    }

    private func handleStreamStopped(kind: String, generation gen: UInt64, error: Error?) async {
        guard screenStream != nil, await stopScreenShare(onlyIfGeneration: gen) else { return }
        let reason = error?.localizedDescription ?? "Capture ended."
        emitSourceEnded(kind: kind, reason: reason)
    }

    private func emitSystemAudio(sampleRate: Int, pcmBase64: String) {
        guard let webView else { return }
        webView.evaluateJavaScript(
            "window.__clankyNativeLiveVoiceMediaDispatch?.systemAudio(\(sampleRate), '\(pcmBase64)');",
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
