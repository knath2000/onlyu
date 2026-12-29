// Mac check for VoiceBoost.swift. Run: scripts/tests/voice-boost/run.sh
import AVFoundation
import MediaToolbox

setbuf(stdout, nil)
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
var failures = 0
func expect(_ ok: Bool, _ what: String) {
    if !ok { failures += 1; print("FAILED: \(what)") }
}

/// What the tap put out, by the stream's own time.
struct Sound {
    let samples: [Float]
    let rate = 48_000.0

    func at(_ from: Double, _ to: Double, _ channel: Int) -> [Float] {
        let first = max(0, Int(from * rate)), end = min(samples.count / 2, Int(to * rate))
        return first < end ? (first..<end).map { samples[$0 * 2 + channel] } : []
    }
    /// Every 10 ms.
    func loudness(_ from: Int, _ to: Int) -> [Double] {
        stride(from: from * 48_000, to: to * 48_000, by: 480).map { first in
            (0..<480).reduce(0.0) { $0 + Double(samples[(first + $1) * 2] * samples[(first + $1) * 2]) / 480 }.squareRoot()
        }
    }
    func level(_ from: Double, _ to: Double, _ channel: Int = 0) -> Double {
        let part = at(from, to, channel)
        return 10 * log10(part.reduce(0) { $0 + Double($1 * $1) } / Double(max(1, part.count)) + 1e-12)
    }
    /// The loudest moment near `time`.
    func click(_ time: Double) -> Double? {
        // The sample has them 0.14 s after the full half second.
        let part = at(time - 0.1, time + 0.4, 1)
        guard let top = part.map(abs).max(), top > 0.02, let index = part.firstIndex(where: { abs($0) > top / 2 }) else { return nil }
        return time - 0.1 + Double(index) / rate
    }
    var peak: Float { samples.map(abs).max() ?? 0 }
}

func chain(_ item: AVPlayerItem) -> VoiceBoostChain? {
    guard let tap = item.audioMix?.inputParameters.first?.audioTapProcessor else { return nil }
    return Unmanaged<VoiceBoostChain>.fromOpaque(MTAudioProcessingTapGetStorage(tap)).takeUnretainedValue()
}

func sound(_ item: AVPlayerItem) -> Sound {
    guard let chain = chain(item) else { return Sound(samples: []) }
    return Sound(samples: Array(UnsafeBufferPointer(start: chain.recording, count: VoiceBoostChain.recordingLength)))
}

@MainActor
func start(_ url: URL, from: Double = 0, on: Bool = true, rate: Float = 1) async -> AVPlayer {
    let item = AVPlayerItem(url: url)
    item.audioMix = VoiceBoost.mix(on: on)
    let player = AVPlayer(playerItem: item)
    if from > 0 { await player.seek(to: CMTime(seconds: from, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero) }
    player.rate = rate
    return player
}

@MainActor
func finish(_ player: AVPlayer, _ what: String) -> Sound {
    let item = player.currentItem!
    print("  \(what): \(VoiceBoost.report(item.audioMix))")
    expect(item.status == .readyToPlay && player.timeControlStatus == .playing, "\(what) plays")
    let result = sound(item)
    player.pause()
    return result
}

/// Playback time lost while `work` and the second after it run, and how often it wasn't playing.
@MainActor
func lost(_ player: AVPlayer, _ work: () -> Void) async throws -> (Double, Int) {
    let from = player.currentTime().seconds, at = Date()
    var stalls = 0
    work()
    while Date().timeIntervalSince(at) < 1 {
        if player.timeControlStatus != .playing { stalls += 1 }
        try await Task.sleep(for: .milliseconds(5))
    }
    return (Date().timeIntervalSince(at) - (player.currentTime().seconds - from), stalls)
}

func ms(_ seconds: Double) -> String { String(format: "%+.2f ms", seconds * 1_000) }

/// Clicks are a second apart. Against one that plays as it was, boosted ones are late by `delay`. Only
/// within one run: the tap's own times can be off by a constant.
func compare(_ sound: Sound, original: Double, _ times: [(at: Double, on: Bool)], delay: Double, _ what: String) {
    guard let base = sound.click(original) else { return expect(false, "\(what): click at \(original) s") }
    for (time, on) in times {
        guard let click = sound.click(time) else { expect(false, "\(what): click at \(time) s"); continue }
        let late = click - base - (time - original)
        print("  \(what): click \(time) s \(on ? "boosted" : "original") \(ms(late))")
        expect(abs(late - (on ? delay : 0)) < 0.004, "\(what): click at \(time) s in time")
    }
}

/// Clicks come as late as the units say and stay on the right; also after a seek, and turned off and on.
@MainActor
func timing(_ url: URL) async throws {
    let player = await start(url)
    let mix = player.currentItem?.audioMix
    func turn(_ on: Bool, at time: Double) async throws {
        while player.currentTime().seconds < time { try await Task.sleep(for: .milliseconds(10)) }
        let (gone, stalls) = try await lost(player) { VoiceBoost.turn(mix, on: on) }
        print("  turned \(on ? "on" : "off"): lost \(ms(gone)), stalled \(stalls)")
        expect(abs(gone) < 0.05 && stalls == 0, "turning it on or off doesn't break the sound")
    }
    try await turn(false, at: 3)
    try await turn(true, at: 5)
    try await Task.sleep(for: .seconds(2.5))
    let delay = chain(player.currentItem!)!.delay
    expect(delay < 0.1, "late by less than 0.1 s")
    let first = sound(player.currentItem!)
    compare(first, original: 3.5, [(1.5, true), (2.5, true), (4.5, false), (6.5, true), (7.5, true)], delay: delay, "turned")
    expect(first.level(5.5, 8, 1) - first.level(5.5, 8, 0) > 20, "stereo kept")

    await player.seek(to: CMTime(seconds: 5.2, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    try await turn(false, at: 7)
    try await Task.sleep(for: .seconds(0.7))
    let after = finish(player, "after a seek")
    expect(after.click(3.5) == nil && VoiceBoost.report(mix).contains("starts=2"), "a seek starts afresh")
    compare(after, original: 7.5, [(5.5, true), (6.5, true)], delay: delay, "after a seek")
}

/// SeamlessSwitch between two boosted players: the sound that is heard never drops.
@MainActor
func change(_ url: URL) async throws {
    let reference = await start(url, from: 14)
    let old = await start(url, from: 16)
    try await Task.sleep(for: .seconds(1.5))
    let item = AVPlayerItem(url: url)
    item.audioMix = VoiceBoost.mix()
    let result = try await SeamlessSwitch.run(from: old, to: item)
    // Nothing of the old one is heard past here.
    let stopped = old.currentTime().seconds
    old.pause()
    try await Task.sleep(for: .seconds(1.5))
    while reference.currentTime().seconds < stopped + 1.5 { try await Task.sleep(for: .milliseconds(50)) }
    let whole = sound(reference.currentItem!).loudness(14, 24)
    let end = Int((stopped + 1.2 - 14) * 100), stop = Int((stopped - 14) * 100)
    /// The tap's own times can be off, so each recording is placed by what it says.
    func placed(_ sound: Sound, _ part: Range<Int>) -> [Double] {
        let raw = sound.loudness(10, 28)
        var best = (score: -1.0, shift: 0)
        for shift in -400...400 {
            var both = 0.0, one = 0.0, two = 0.0
            for index in part where raw.indices.contains(index + 400 + shift) {
                let x = whole[index], y = raw[index + 400 + shift]
                both += x * y; one += x * x; two += y * y
            }
            let score = both / (one * two + 1e-20).squareRoot()
            if score > best.score { best = (score, shift) }
        }
        print("  placed: match \(String(format: "%.2f", best.score)), \(best.shift * 10) ms off")
        expect(best.score > 0.95, "a recording is found again")
        return whole.indices.map { raw.indices.contains($0 + 400 + best.shift) ? raw[$0 + 400 + best.shift] : 0 }
    }
    let first = placed(sound(old.currentItem!), (stop - 180)..<(stop - 100)), second = placed(sound(item), (end - 60)..<end)
    var lowest = 0.0, at = 0.0, quiet = 0
    for index in (stop - 150)..<end where whole[index] > 0.02 {
        // Both say the same thing at the same time, so their loudness adds up.
        let heard = (index < stop ? first[index] : 0) + second[index]
        let drop = 20 * log10(heard / whole[index] + 1e-6)
        if drop < -9 { quiet += 1 }
        if drop < lowest { (lowest, at) = (drop, Double(index) / 100 + 14) }
    }
    print("  switch: offset \(ms(result.offset / 1_000)), took \(String(format: "%.2f", result.seconds)) s, old stopped at " +
          "\(String(format: "%.2f", stopped)) s, " +
          "deepest drop \(String(format: "%.1f", lowest)) dB at \(String(format: "%.2f", at)) s, too quiet for \(quiet * 10) ms")
    // Volumes change a block of 43 ms at a time, so the two may miss each other by one.
    expect(quiet <= 5, "no gap in a switch")
}

/// Speech over noise: the noise goes down against the speech.
@MainActor
func speech(_ url: URL) async throws {
    let plain = await start(url, from: 13, on: false), boosted = await start(url, from: 13)
    try await Task.sleep(for: .seconds(11))
    let a = finish(plain, "original"), b = finish(boosted, "boosted")
    let noise = b.level(15, 15.9) - a.level(15, 15.9), voice = b.level(16.5, 22) - a.level(16.5, 22)
    print("  noise \(String(format: "%+.1f", noise)) dB, speech \(String(format: "%+.1f", voice)) dB, " +
          "peak \(a.peak) -> \(b.peak)")
    expect(voice - noise > 5, "speech stands out more")
    expect(voice > -1, "speech no quieter")
    expect(b.peak > 0.05 && b.peak <= 1, "neither silent nor clipped")
}

/// Twice as fast, given to an item that already plays, and to the very end.
@MainActor
func rest(_ url: URL) async throws {
    let player = await start(url, from: 10, rate: 2)
    // Not counting the time to load.
    while player.currentTime().seconds < 10.5 { try await Task.sleep(for: .milliseconds(20)) }
    let from = player.currentTime().seconds, at = Date()
    try await Task.sleep(for: .seconds(3))
    let speed = (player.currentTime().seconds - from) / Date().timeIntervalSince(at)
    print("  at 2x: \(String(format: "%.3f", speed))x, \(VoiceBoost.report(player.currentItem?.audioMix))")
    expect(abs(speed - 2) < 0.05, "2x keeps up")
    player.rate = 1
    player.currentItem?.audioMix = nil
    try await Task.sleep(for: .seconds(1.5))
    // Not without a break, which is known.
    let (gone, _) = try await lost(player) { player.currentItem?.audioMix = VoiceBoost.mix() }
    print("  given while playing: lost \(ms(gone)), \(VoiceBoost.report(player.currentItem?.audioMix))")
    expect(gone < 0.6 && !VoiceBoost.report(player.currentItem?.audioMix).contains("calls=0"), "works when given while playing")
    // As Picture in Picture does at other speeds.
    player.rate = 1.5
    try await Task.sleep(for: .seconds(1))
    for what in ["taken away", "given back"] {
        // At 1.5x a second has 1.5 s of the video.
        let before = player.currentTime().seconds, began = Date()
        player.currentItem?.audioMix = what == "taken away" ? nil : VoiceBoost.mix()
        try await Task.sleep(for: .seconds(2))
        let gone = Date().timeIntervalSince(began) - (player.currentTime().seconds - before) / 1.5
        print("  \(what) at 1.5x: lost \(ms(gone)), \(VoiceBoost.report(player.currentItem?.audioMix))")
        expect(gone < 0.6 && player.timeControlStatus == .playing, "plays on when \(what) at 1.5x")
    }
    let back = VoiceBoost.report(player.currentItem?.audioMix)
    expect(back.hasPrefix("on") && !back.contains("calls=0"), "works again when given back")
    player.rate = 1
    await player.seek(to: CMTime(seconds: 27, preferredTimescale: 600))
    try await Task.sleep(for: .seconds(5))
    print("  end: \(String(format: "%.2f", player.currentTime().seconds)) of \(String(format: "%.2f", player.currentItem!.duration.seconds)) s")
    expect(player.timeControlStatus == .paused && player.currentTime().seconds > 29.8, "ends")
}

/// The sound itself follows the speed, boosted or not. The player's clock does so even when the sound doesn't.
/// Goes by the loudness of speech: at 2x the 2 ms clicks fall into what is left out.
@MainActor
func speed(_ url: URL) async throws {
    let from = 15.0, to = 22.0
    @MainActor func heard(_ rate: Float, _ on: Bool) async throws -> [Double] {
        let player = await start(url, from: from, on: on, rate: rate)
        while player.currentTime().seconds < to + 0.5 * Double(rate) { try await Task.sleep(for: .milliseconds(20)) }
        let all = finish(player, "at \(rate)x \(on ? "boosted" : "original")").loudness(0, 60)
        // The tap's own times can be off, so from the first sound.
        return Array(all.drop { $0 < 0.001 })
    }
    /// How well `sound` matches `whole` played `rate` times as fast, 1 being the same.
    func match(_ sound: [Double], _ whole: [Double], _ rate: Double) -> Double {
        let count = Int((to - from - 1) * 100 / rate)
        return (-30...30).map { shift in
            var x = 0.0, y = 0.0, xx = 0.0, yy = 0.0, xy = 0.0, n = 0.0
            for index in 30..<count where sound.indices.contains(index + shift) && whole.indices.contains(Int(Double(index) * rate)) {
                let a = sound[index + shift], b = whole[Int(Double(index) * rate)]
                x += a; y += b; xx += a * a; yy += b * b; xy += a * b; n += 1
            }
            return (n * xy - x * y) / ((n * xx - x * x) * (n * yy - y * y) + 1e-20).squareRoot()
        }.max() ?? 0
    }
    try await withThrowingTaskGroup(of: Void.self) { group in
        for on in [true, false] {
            group.addTask { @MainActor in
                async let normal = heard(1, on)
                async let slow = heard(0.5, on)
                async let quick = heard(1.5, on)
                async let double = heard(2, on)
                let whole = try await normal
                for (rate, sound) in try await [(0.5, slow), (1.5, quick), (2, double)] {
                    let right = match(sound, whole, rate), wrong = match(sound, whole, 1)
                    print("  \(rate)x \(on ? "boosted" : "original"): match with \(rate)x \(String(format: "%.2f", right)), with 1x \(String(format: "%.2f", wrong))")
                    expect(right > 0.8 && right > wrong + 0.2, "the sound at \(rate)x has that speed")
                }
            }
        }
        try await group.waitForAll()
    }
}

@MainActor
func check() async throws {
    let server = LoopbackServer { file, reply in
        let data = try? Data(contentsOf: folder.appendingPathComponent(file))
        reply(data.map { .init(type: file.hasSuffix("m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4", data: $0) })
    }
    let url = try await server.start().appendingPathComponent("index.m3u8")
    defer { server.stop() }
    switch CommandLine.arguments[2] {
    case "timing": try await timing(url)
    case "speech": try await speech(url)
    case "switch": try await change(url)
    case "speed": try await speed(url)
    default: try await rest(url)
    }
}

Task { @MainActor in
    do { try await check() } catch { failures += 1; print("FAILED: \(error)") }
    exit(failures == 0 ? 0 : 1)
}
RunLoop.main.run()
