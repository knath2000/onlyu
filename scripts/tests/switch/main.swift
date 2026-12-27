// Mac check for SeamlessSwitch.swift. Run: scripts/tests/switch/run.sh
import AVFoundation

setbuf(stdout, nil)
let folder = URL(fileURLWithPath: CommandLine.arguments[1])
var failures = 0
func expect(_ ok: Bool, _ what: String) {
    if !ok { failures += 1; print("FAILED: \(what)") }
}

func serve(_ name: String) async throws -> (LoopbackServer, URL) {
    let server = LoopbackServer { file, reply in
        let data = try? Data(contentsOf: folder.appendingPathComponent(name).appendingPathComponent(file))
        // Slow, as from the network.
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.15) {
            reply(data.map { .init(type: file.hasSuffix("m3u8") ? "application/vnd.apple.mpegurl" : "video/mp4", data: $0) })
        }
    }
    return (server, try await server.start().appendingPathComponent("index.m3u8"))
}

@MainActor
func check() async throws {
    let (lowServer, low) = try await serve("low")
    let (highServer, high) = try await serve("high")
    defer { lowServer.stop(); highServer.stop() }
    var player = AVPlayer(url: low)
    player.play()
    while player.timeControlStatus != .playing { try await Task.sleep(for: .milliseconds(50)) }
    try await Task.sleep(for: .seconds(1))

    /// The loudest player that is really running, watched while `work` runs.
    func quietest(_ players: @escaping @MainActor () -> [AVPlayer], _ work: () async throws -> Void) async throws -> Float {
        var lowest: Float = 1
        let watch = Task { @MainActor in
            while !Task.isCancelled {
                let sum = players().filter { $0.timeControlStatus == .playing }.map(\.volume).reduce(0, +)
                lowest = min(lowest, sum)
                try? await Task.sleep(for: .milliseconds(5))
            }
        }
        defer { watch.cancel() }
        try await work()
        return lowest
    }

    for (name, url, rate) in [("up", high, Float(1)), ("down", low, 1), ("up at 2x", high, 2), ("down at 1.5x", low, 1.5)] {
        player.rate = rate
        try await Task.sleep(for: .milliseconds(500))
        let old = player
        var second: AVPlayer?
        var result: SeamlessSwitch.Result?
        let before = old.currentTime().seconds
        let started = Date()
        let lowest = try await quietest({ [old] + (second.map { [$0] } ?? []) }) {
            result = try await SeamlessSwitch.run(from: old, to: AVPlayerItem(url: url), prepare: { second = $0 })
        }
        guard let result else { return }
        player = result.player
        old.pause()
        try await Task.sleep(for: .milliseconds(700))
        let drift = player.currentTime().seconds - before - Date().timeIntervalSince(started) * Double(rate)
        print("  \(name): offset \(String(format: "%.1f", result.offset)) ms, took \(String(format: "%.2f", result.seconds)) s, " +
              "quietest \(String(format: "%.2f", lowest)), drift \(String(format: "%.3f", drift)) s")
        expect(abs(result.offset) <= 40, "\(name): in step")
        expect(lowest > 0.85, "\(name): always audible")
        expect(abs(drift) < 0.1, "\(name): no time lost")
        expect(player.timeControlStatus == .playing && player.volume == 1 && player.rate == rate, "\(name): plays on")
    }

    // Moved, paused or given up part-way: the first player carries on.
    player.rate = 1
    for what in ["seek", "pause", "cancel"] {
        let old = player
        let task = Task { @MainActor in try await SeamlessSwitch.run(from: old, to: AVPlayerItem(url: high)) }
        try await Task.sleep(for: .milliseconds(1_200))
        switch what {
        case "seek": await old.seek(to: CMTime(seconds: 60, preferredTimescale: 600))
        case "pause": old.pause()
        default: task.cancel()
        }
        var threw = false
        do { _ = try await task.value } catch { threw = true; print("  \(what): \(error)") }
        expect(threw && old.volume == 1, "\(what): stays with the first player")
        old.play()
        try await Task.sleep(for: .milliseconds(500))
        expect(old.timeControlStatus == .playing, "\(what): still plays")
    }
    player.pause()
}

try await check()
print(failures == 0 ? "switch: ok" : "switch: \(failures) FAILED")
exit(failures == 0 ? 0 : 1)
