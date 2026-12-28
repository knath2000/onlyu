import AVFoundation
import AudioToolbox
import MediaToolbox

/// Makes speech in a stream easier to hear: the background is turned down, then levels are evened out.
///
/// YouTube's own voice boost is another audio track, which it only gives its desktop player
/// (docs/VOICE_BOOST.md), so this works on the sound as it plays. Mac check:
/// `scripts/tests/voice-boost/run.sh`.
enum VoiceBoost {
    /// Before iOS 27 a stream's sound can't be reached, only a file's.
    static var isSupported: Bool {
        if #available(iOS 27, macOS 27, *) { return true }
        return false
    }

    /// For one player item: two items can play at once, and each needs its own.
    ///
    /// Giving a playing item its mix, or taking it away, loses up to 0.3 s of sound. `turn` doesn't.
    static func mix(on: Bool = true) -> AVAudioMix? {
        guard #available(iOS 27, macOS 27, *) else { return nil }
        var callbacks = MTAudioProcessingTapCallbacks(
            version: kMTAudioProcessingTapCallbacksVersion_0,
            clientInfo: Unmanaged.passRetained(VoiceBoostChain(isWanted: on)).toOpaque(),
            init: { _, info, storage in storage.pointee = info },
            finalize: { Unmanaged<VoiceBoostChain>.fromOpaque(MTAudioProcessingTapGetStorage($0)).release() },
            prepare: { VoiceBoost.chain($0).prepare(maxFrames: $1, format: $2.pointee) },
            unprepare: { VoiceBoost.chain($0).unprepare() },
            process: { VoiceBoost.chain($0).process($0, $1, $2, $3, $4, $5) })
        var wanted = VoiceBoostChain.format(rate: 48_000, channels: 2)
        var format: CMAudioFormatDescription?
        CMAudioFormatDescriptionCreate(allocator: nil, asbd: &wanted, layoutSize: 0, layout: nil, magicCookieSize: 0,
                                       magicCookie: nil, extensions: nil, formatDescriptionOut: &format)
        var tap: MTAudioProcessingTap?
        // After the speed change: a tap before it makes a stream's sound stay at 1x at every speed.
        guard MTAudioProcessingTapCreateWithPreferredFormat(nil, &callbacks, kMTAudioProcessingTapCreationFlag_PostEffects,
                                                            format, &tap) == noErr, let tap else {
            // No tap, so no `finalize` either.
            callbacks.clientInfo.map { Unmanaged<VoiceBoostChain>.fromOpaque($0).release() }
            return nil
        }
        let parameters = AVMutableAudioMixInputParameters()
        parameters.trackID = AVAudioMixInputParametersTrackID.mixID.rawValue
        parameters.audioTapProcessor = tap
        let mix = AVMutableAudioMix()
        mix.inputParameters = [parameters]
        return mix
    }

    /// False when the item has no mix to turn on or off.
    @discardableResult
    static func turn(_ mix: AVAudioMix?, on: Bool) -> Bool {
        guard let tap = mix?.inputParameters.first?.audioTapProcessor else { return false }
        chain(tap).isWanted = on
        return true
    }

    /// How it is doing, for the log.
    static func report(_ mix: AVAudioMix?) -> String {
        guard let tap = mix?.inputParameters.first?.audioTapProcessor else { return "none" }
        return chain(tap).report
    }

    fileprivate static func chain(_ tap: MTAudioProcessingTap) -> VoiceBoostChain {
        Unmanaged<VoiceBoostChain>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
    }
}

/// The audio units behind one tap. `process` runs on the audio thread: it may not allocate, lock or wait.
///
/// The units need to hear a little ahead, and the tap only ever gives what plays now: asked twice it gives
/// the same again, and what it gives beyond that isn't what comes next (macOS 27.4, against its header).
/// So the boosted sound is late by `latency`, which rules out the slower, better voice model (139 ms).
final class VoiceBoostChain {
    /// Percent of the sound that is voice only. The rest is the original, so the background stays, quieter.
    private static let isolation: Float = 75
    /// Seconds from the original to the boosted sound and back.
    private static let fade = 0.03

    /// Set from the main thread, picked up by the next `process`.
    var isWanted: Bool

    private var units: [AudioUnit] = []
    private var last: AudioUnit?
    private var channels = 0
    private var isInterleaved = false
    private var slice = 0
    /// Planar, a buffer per channel: what the tap gave, the copy the units may write to, and what comes out.
    private var input: [UnsafeMutablePointer<Float>] = []
    private var feed: [UnsafeMutablePointer<Float>] = []
    private var output: [UnsafeMutablePointer<Float>] = []
    private var inputList: UnsafeMutableAudioBufferListPointer?
    private var outputList: UnsafeMutableAudioBufferListPointer?
    /// Only for a tap that wants its channels interleaved.
    private var woven: UnsafeMutablePointer<Float>?

    private var clock = 0.0
    private var latency = 0
    private var isRunning = false
    /// Frames until the units put out sound rather than what they began with.
    private var warming = 0
    /// How much of what comes out is boosted, 0 to 1.
    private var share: Float = 0
    /// How much of `input` the units have had in this round.
    private var fed = 0
    private var available = 0
    private var ended = false
    /// Frames of silence given after the end, to get the last of the sound out.
    private var tail = 0

    // Written by the audio thread and only read for the log.
    private var problem = "not started"
    private var rate = 0.0
    private var calls = 0
    private var starts = 0
    private var short = 0
    private var peak: Float = 0
    private var worst = 0.0

    #if VOICE_BOOST_TEST
    /// What came out for each moment of the stream's first minute. A start or a seek clears it.
    static let recordingLength = 48_000 * 60 * 2
    let recording = UnsafeMutablePointer<Float>.allocate(capacity: recordingLength)
    private var moment = 0
    var delay: Double { Double(latency) / rate }
    #endif

    var report: String {
        "\(isWanted ? problem : "off") \(Int(rate))Hz \(channels)ch delay=\(rate > 0 ? Int(Double(latency) / rate * 1_000) : 0)ms calls=\(calls) " +
            "starts=\(starts) short=\(short) peak=\(String(format: "%.2f", peak)) worst=\(String(format: "%.1f", worst * 1_000))ms"
    }

    init(isWanted: Bool) { self.isWanted = isWanted }

    deinit { unprepare() }

    static func format(rate: Double, channels: Int) -> AudioStreamBasicDescription {
        AudioStreamBasicDescription(
            mSampleRate: rate, mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagsNativeFloatPacked | kAudioFormatFlagIsNonInterleaved,
            mBytesPerPacket: 4, mFramesPerPacket: 1, mBytesPerFrame: 4, mChannelsPerFrame: UInt32(channels),
            mBitsPerChannel: 32, mReserved: 0)
    }

    // MARK: Setting up

    /// Can come more than once.
    func prepare(maxFrames: Int, format: AudioStreamBasicDescription) {
        unprepare()
        rate = format.mSampleRate
        channels = Int(format.mChannelsPerFrame)
        isInterleaved = format.mFormatFlags & kAudioFormatFlagIsNonInterleaved == 0 && channels > 1
        guard format.mFormatID == kAudioFormatLinearPCM, format.mFormatFlags & kAudioFormatFlagIsFloat != 0,
              format.mBitsPerChannel == 32, channels == 1 || channels == 2 else {
            problem = "can't take \(format.mBitsPerChannel) bit"
            return
        }
        slice = max(maxFrames, 4_096)
        for _ in 0..<channels {
            input.append(.allocate(capacity: slice))
            feed.append(.allocate(capacity: slice))
            output.append(.allocate(capacity: slice))
        }
        inputList = AudioBufferList.allocate(maximumBuffers: channels)
        outputList = AudioBufferList.allocate(maximumBuffers: channels)
        if isInterleaved { woven = .allocate(capacity: slice * channels) }
        do {
            try makeUnits()
            problem = "on"
        } catch {
            dropUnits()
            problem = "failed \((error as NSError).code)"
        }
        restart()
    }

    func unprepare() {
        dropUnits()
        (input + feed + output).forEach { $0.deallocate() }
        input = []
        feed = []
        output = []
        inputList.map { free($0.unsafeMutablePointer) }
        outputList.map { free($0.unsafeMutablePointer) }
        inputList = nil
        outputList = nil
        woven?.deallocate()
        woven = nil
        problem = "stopped"
    }

    private func dropUnits() {
        last = nil
        for unit in units {
            AudioUnitUninitialize(unit)
            AudioComponentInstanceDispose(unit)
        }
        units = []
    }

    private func check(_ status: OSStatus) throws {
        if status != noErr { throw NSError(domain: NSOSStatusErrorDomain, code: Int(status)) }
    }

    private func makeUnits() throws {
        let isolate = try add(kAudioUnitSubType_AUSoundIsolation)
        try set(isolate, AudioUnitParameterID(kAUSoundIsolationParam_SoundToIsolate), Float(kAUSoundIsolationSoundType_Voice))
        try set(isolate, AudioUnitParameterID(kAUSoundIsolationParam_WetDryMixPercent), Self.isolation)

        let level = try add(kAudioUnitSubType_DynamicsProcessor)
        try set(level, kDynamicsProcessorParam_Threshold, -20)
        try set(level, kDynamicsProcessorParam_HeadRoom, 8)
        try set(level, kDynamicsProcessorParam_AttackTime, 0.008)
        try set(level, kDynamicsProcessorParam_ReleaseTime, 0.2)
        try set(level, kDynamicsProcessorParam_OverallGain, 3)

        try add(kAudioUnitSubType_PeakLimiter)

        var seconds = 0.0
        for unit in units {
            try check(AudioUnitInitialize(unit))
            // Only right from here on: it depends on the channels.
            var own = 0.0
            var size = UInt32(MemoryLayout<Double>.size)
            try check(AudioUnitGetProperty(unit, kAudioUnitProperty_Latency, kAudioUnitScope_Global, 0, &own, &size))
            seconds += own
        }
        latency = Int((seconds * rate).rounded())
        last = units.last
    }

    private func set(_ unit: AudioUnit, _ parameter: AudioUnitParameterID, _ value: Float) throws {
        try check(AudioUnitSetParameter(unit, parameter, kAudioUnitScope_Global, 0, value, 0))
    }

    /// The first unit is fed by the tap, every other by the one before it.
    @discardableResult
    private func add(_ kind: UInt32) throws -> AudioUnit {
        var wanted = AudioComponentDescription(componentType: kAudioUnitType_Effect, componentSubType: kind,
                                               componentManufacturer: kAudioUnitManufacturer_Apple,
                                               componentFlags: 0, componentFlagsMask: 0)
        guard let component = AudioComponentFindNext(nil, &wanted) else {
            throw NSError(domain: NSOSStatusErrorDomain, code: Int(kAudioUnitErr_InvalidElement))
        }
        var made: AudioUnit?
        try check(AudioComponentInstanceNew(component, &made))
        guard let unit = made else { throw NSError(domain: NSOSStatusErrorDomain, code: -1) }
        let previous = units.last
        units.append(unit)
        var format = Self.format(rate: rate, channels: channels)
        for scope in [kAudioUnitScope_Input, kAudioUnitScope_Output] {
            try check(AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat, scope, 0, &format,
                                           UInt32(MemoryLayout.size(ofValue: format))))
        }
        var most = UInt32(slice)
        try check(AudioUnitSetProperty(unit, kAudioUnitProperty_MaximumFramesPerSlice, kAudioUnitScope_Global, 0, &most, 4))
        if let previous {
            var link = AudioUnitConnection(sourceAudioUnit: previous, sourceOutputNumber: 0, destInputNumber: 0)
            try check(AudioUnitSetProperty(unit, kAudioUnitProperty_MakeConnection, kAudioUnitScope_Input, 0, &link,
                                           UInt32(MemoryLayout.size(ofValue: link))))
        } else {
            var feed = AURenderCallbackStruct(inputProc: { info, _, _, _, frames, list in
                guard let list else { return kAudioUnitErr_InvalidParameter }
                return Unmanaged<VoiceBoostChain>.fromOpaque(info).takeUnretainedValue()
                    .pull(Int(frames), UnsafeMutableAudioBufferListPointer(list))
            }, inputProcRefCon: Unmanaged.passUnretained(self).toOpaque())
            try check(AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback, kAudioUnitScope_Input, 0, &feed,
                                           UInt32(MemoryLayout.size(ofValue: feed))))
        }
        return unit
    }

    // MARK: On the audio thread

    /// Nothing older may come out.
    private func restart() {
        for unit in units { AudioUnitReset(unit, kAudioUnitScope_Global, 0) }
        isRunning = isWanted && last != nil
        share = isRunning ? 1 : 0
        warming = 0
        ended = false
        tail = 0
    }

    func process(_ tap: MTAudioProcessingTap, _ frames: Int, _ flags: MTAudioProcessingTapFlags,
                 _ list: UnsafeMutablePointer<AudioBufferList>, _ framesOut: UnsafeMutablePointer<Int>,
                 _ flagsOut: UnsafeMutablePointer<MTAudioProcessingTapFlags>) {
        calls += 1
        guard frames <= slice else {
            // A kind of sound `prepare` didn't take.
            if MTAudioProcessingTapGetSourceAudio(tap, frames, list, flagsOut, nil, framesOut) != noErr { framesOut.pointee = 0 }
            return
        }
        let began = mach_absolute_time()
        var state = fetch(tap, frames)
        // A start or a seek. It comes with the sound; `flags` doesn't have it.
        if state & kMTAudioProcessingTapFlag_StartOfStream != 0 {
            restart()
            starts += 1
        }
        if state & kMTAudioProcessingTapFlag_EndOfStream != 0 { ended = true }
        if isWanted, !isRunning, last != nil {
            // Turned on: the original goes on until the units have something.
            for unit in units { AudioUnitReset(unit, kAudioUnitScope_Global, 0) }
            isRunning = true
            warming = latency
        }
        var made = available
        if isRunning, let last {
            if ended {
                tail += frames - available
                made = frames
                if tail < latency { state &= ~kMTAudioProcessingTapFlag_EndOfStream } else { state |= kMTAudioProcessingTapFlag_EndOfStream }
            }
            if made > 0 {
                fed = 0
                if render(last, made) { blend(made) } else {
                    // The original from here on.
                    self.last = nil
                    isRunning = false
                    problem = "failed while playing"
                }
            }
        }
        if !isRunning { for channel in 0..<channels { output[channel].update(from: input[channel], count: made) } }
        if share == 0, !isWanted { isRunning = false }
        deliver(made, UnsafeMutableAudioBufferListPointer(list))
        framesOut.pointee = made
        flagsOut.pointee = state
        worst = max(worst, Double(mach_absolute_time() - began) * Self.tick)
    }

    /// Puts the original into `output` as far as it is wanted.
    private func blend(_ frames: Int) {
        let step = Float(1 / (Self.fade * rate))
        for frame in 0..<frames {
            if warming > 0 { warming -= 1 } else {
                share = isWanted ? min(1, share + step) : max(0, share - step)
            }
            if share == 1 { continue }
            for channel in 0..<channels {
                output[channel][frame] = input[channel][frame] + (output[channel][frame] - input[channel][frame]) * share
            }
        }
    }

    private static let tick: Double = {
        var info = mach_timebase_info_data_t()
        mach_timebase_info(&info)
        return Double(info.numer) / Double(info.denom) / 1_000_000_000
    }()

    private func render(_ unit: AudioUnit, _ frames: Int) -> Bool {
        guard let outputList else { return false }
        for channel in 0..<channels {
            outputList[channel] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(frames * 4), mData: output[channel])
        }
        var time = AudioTimeStamp()
        time.mSampleTime = clock
        time.mFlags = .sampleTimeValid
        clock += Double(frames)
        var flags = AudioUnitRenderActionFlags()
        guard AudioUnitRender(unit, &flags, &time, 0, UInt32(frames), outputList.unsafeMutablePointer) == noErr else { return false }
        // A unit may answer with buffers of its own.
        for channel in 0..<channels {
            guard let data = outputList[channel].mData?.assumingMemoryBound(to: Float.self) else { return false }
            if data != output[channel] { output[channel].update(from: data, count: frames) }
        }
        return true
    }

    /// The first unit asks for sound.
    private func pull(_ frames: Int, _ list: UnsafeMutableAudioBufferListPointer) -> OSStatus {
        guard frames <= slice, list.count == channels else { return kAudioUnitErr_TooManyFramesToProcess }
        let count = min(frames, slice - fed)
        for channel in 0..<channels {
            feed[channel].update(from: input[channel] + fed, count: count)
            if count < frames { (feed[channel] + count).update(repeating: 0, count: frames - count) }
            list[channel].mData = UnsafeMutableRawPointer(feed[channel])
            list[channel].mDataByteSize = UInt32(frames * 4)
        }
        fed += count
        return noErr
    }

    /// The tap's next sound into `input`, with silence for what isn't there. Only once a round.
    private func fetch(_ tap: MTAudioProcessingTap, _ frames: Int) -> MTAudioProcessingTapFlags {
        guard let inputList else { return 0 }
        if isInterleaved {
            inputList[0] = AudioBuffer(mNumberChannels: UInt32(channels), mDataByteSize: UInt32(frames * channels * 4), mData: woven)
            inputList.count = 1
        } else {
            for channel in 0..<channels {
                inputList[channel] = AudioBuffer(mNumberChannels: 1, mDataByteSize: UInt32(frames * 4), mData: input[channel])
            }
        }
        var flags: MTAudioProcessingTapFlags = 0
        var range = CMTimeRange.invalid
        available = 0
        if MTAudioProcessingTapGetSourceAudio(tap, frames, inputList.unsafeMutablePointer, &flags, &range, &available) != noErr {
            available = 0
        }
        available = min(available, frames)
        for channel in 0..<channels {
            if isInterleaved, let woven {
                for frame in 0..<available { input[channel][frame] = woven[frame * channels + channel] }
            } else if let data = inputList[channel].mData?.assumingMemoryBound(to: Float.self), data != input[channel] {
                // The tap may answer with buffers of its own.
                input[channel].update(from: data, count: available)
            }
            if available < frames { (input[channel] + available).update(repeating: 0, count: frames - available) }
        }
        if available < frames, flags & kMTAudioProcessingTapFlag_EndOfStream == 0, !ended { short += 1 }
        #if VOICE_BOOST_TEST
        if flags & kMTAudioProcessingTapFlag_StartOfStream != 0 || calls == 1 {
            recording.update(repeating: 0, count: Self.recordingLength)
        }
        moment = range.start.isNumeric ? Int((range.start.seconds * 48_000).rounded()) : -1
        #endif
        return flags
    }

    private func deliver(_ frames: Int, _ list: UnsafeMutableAudioBufferListPointer) {
        for channel in 0..<channels {
            for frame in 0..<frames { peak = max(peak, abs(output[channel][frame])) }
        }
        if isInterleaved, let woven {
            for channel in 0..<channels {
                for frame in 0..<frames { woven[frame * channels + channel] = output[channel][frame] }
            }
            list[0].mData = UnsafeMutableRawPointer(woven)
            list[0].mDataByteSize = UInt32(frames * channels * 4)
        } else {
            for channel in 0..<min(channels, list.count) {
                list[channel].mData = UnsafeMutableRawPointer(output[channel])
                list[channel].mDataByteSize = UInt32(frames * 4)
            }
        }
        #if VOICE_BOOST_TEST
        record(list, frames)
        #endif
    }

    #if VOICE_BOOST_TEST
    private func record(_ list: UnsafeMutableAudioBufferListPointer, _ frames: Int) {
        guard list.count == 2, moment >= 0, (moment + frames) * 2 <= Self.recordingLength else { return }
        for channel in 0..<2 {
            guard let data = list[channel].mData?.assumingMemoryBound(to: Float.self) else { return }
            for frame in 0..<frames {
                recording[(moment + frame) * 2 + channel] = data[frame]
                // The check makes no noise.
                data[frame] = 0
            }
        }
    }
    #endif
}
