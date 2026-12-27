// Mac check for LoopbackClipServer.swift: plays the synthetic VP9 clips in AVPlayer through it.
// Run: scripts/tests/vp9/run.sh [seconds per clip]. Not part of test-scripts.sh (needs ffmpeg clips).
import AVFoundation
import VideoToolbox

let clips = URL(fileURLWithPath: CommandLine.arguments[1])
let run = Double(CommandLine.arguments[2]) ?? 10
VTRegisterSupplementalVideoDecoderIfAvailable(kCMVideoCodecType_VP9)
print("vp9 hardware=\(VTIsHardwareDecodeSupported(kCMVideoCodecType_VP9))")

@MainActor func check(_ clip: LoopbackClipServer.Clip) async -> Bool {
    let server = LoopbackClipServer(clip: clip, seconds: 300) { clips.appendingPathComponent($0) }
    defer { server.stop() }
    guard let url = try? await server.start() else { print("\(clip.name): no server"); return false }
    let player = AVPlayer(url: url)
    let output = AVPlayerItemVideoOutput(pixelBufferAttributes: nil)
    player.currentItem?.add(output)
    // Across the first repeat, where the timestamps were moved.
    await player.seek(to: CMTime(seconds: 12, preferredTimescale: 600))
    player.play()
    try? await Task.sleep(for: .seconds(run))
    let item = player.currentItem!
    let time = player.currentTime().seconds
    let event = item.accessLog()?.events.last
    let duration = (try? await item.asset.load(.duration).seconds) ?? 0
    let picture = output.copyPixelBuffer(forItemTime: item.currentTime(), itemTimeForDisplay: nil) != nil
    print("\(clip.name): t=\(time) dur=\(duration) size=\(item.presentationSize) picture=\(picture) " +
          "dropped=\(event?.numberOfDroppedVideoFrames ?? -1) stalls=\(event?.numberOfStalls ?? -1) " +
          "error=\(item.error.map { "\($0)" } ?? "-")")
    player.pause()
    return time > 12 + run * 0.7 && picture && abs(duration - 288) < 1 && Int(item.presentationSize.width) == clip.width
}

var ok = true
for clip in LoopbackClipServer.Clip.all where await !check(clip) { ok = false }
print(ok ? "vp9 loopback: ok" : "vp9 loopback: FAILED")
exit(ok ? 0 : 1)
