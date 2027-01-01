// Mac check for WebMRemuxer.swift and HighResStream.swift: WebM in odd pieces, out of order, with a
// irregular keyframes and the seek index given apart, then played by AVPlayer. Each frame's brightness is its number. Run: scripts/tests/remux/run.sh
import AVFoundation
import VideoToolbox

let folder = URL(fileURLWithPath: CommandLine.arguments[1])
let video = try Data(contentsOf: folder.appendingPathComponent("v.webm"))
let audio = try Data(contentsOf: folder.appendingPathComponent("a.webm"))
var failures = 0
setbuf(stdout, nil)
VTRegisterSupplementalVideoDecoderIfAvailable(kCMVideoCodecType_VP9)
func expect(_ ok: Bool, _ what: String) {
    if !ok { failures += 1; print("FAILED: \(what)") }
}

/// Where each cluster starts, found by its ID.
func clusters(_ data: Data) -> [Int] {
    var found: [Int] = []
    var from = data.startIndex
    while let range = data.range(of: Data([0x1F, 0x43, 0xB6, 0x75]), in: from..<data.endIndex) {
        found.append(range.lowerBound)
        from = range.upperBound
    }
    return found
}

// 1. Any piece size gives the same frames.
var counts: Set<Int> = []
for size in [1_000, 65_537, 9_000_000] {
    let parser = WebMParser()
    var frames: [WebMFrame] = []
    var head: WebMHead?
    parser.onHead = { head = $0 }
    parser.onCluster = { frames += $0 }
    for at in stride(from: 0, to: video.count, by: size) {
        parser.append(video.subdata(in: at..<min(at + size, video.count)), starts: at == 0)
    }
    counts.insert(frames.count)
    expect(head?.width == 3840 && head?.height == 2160, "size \(String(describing: head?.width))")
    expect(frames.first?.isKey == true && frames.map(\.time) == frames.map(\.time).sorted(), "frame order")
}
expect(counts == [1410], "47 s at 30 fps is 1410 frames, got \(counts)")
expect(FragmentedMP4.opusSamples(Data([0xFC])) == 960, "20 ms Opus")

for (width, height, name) in [(3840, 2026, 2160), (2880, 2160, 2160), (2160, 3840, 2160), (2560, 1072, 1440),
                              (1920, 1440, 1440), (1440, 1080, 1080), (1920, 1080, 1080),
                              (1920, 804, 1080), (1280, 720, 720), (960, 720, 720), (1280, 536, 720), (1080, 1920, 1080), (720, 1280, 720),
                              (854, 480, 480), (640, 480, 480), (640, 360, 360), (426, 240, 240), (256, 144, 144)] {
    expect(HighResStream.height(width, height) == name, "\(width)x\(height) is \(name)p")
}

// Any size: for a start from nothing, the first one the page sends will do.
do {
    let any = try HighResStream(height: nil) { _ in }
    let parser = WebMParser()
    var size = 0
    parser.onHead = { size = $0.fileSize }
    parser.append(video.subdata(in: 0..<clusters(video)[0]), starts: true)
    any.addIndex(fileSize: size, times: [0, 5_000])
    any.add(track: 1, mime: "video/webm; codecs=\"vp9\"", data: video.subdata(in: 0..<clusters(video)[0]), starts: true)
    expect(any.takenHeight == 2160, "any size is taken, got \(String(describing: any.takenHeight))")
    any.stop()
}

// A start in the middle, with nothing before it: a partly watched video, or one from a link with a time.
do {
    let from = 20_000
    let part = try HighResStream(height: nil) { _ in }
    for file in [video, audio] {
        let parser = WebMParser()
        var size = 0
        var times: [Int] = []
        parser.onHead = { size = $0.fileSize }
        parser.onCluster = { times.append($0[0].time) }
        parser.append(file, starts: true)
        part.addIndex(fileSize: size, times: times)
        let cuts = clusters(file)
        let first = (times.firstIndex { $0 > from } ?? 1) - 1
        let isVideo = file == video
        for range in [0..<cuts[0], cuts[first]..<file.count] {
            part.add(track: isVideo ? 1 : 0, mime: isVideo ? "video/webm; codecs=\"vp09.00.51.08.01.01.01.01.00\"" : "audio/webm; codecs=\"opus\"",
                     data: file.subdata(in: range), starts: true)
        }
    }
    expect(part.state(from: from, ahead: 10_000).missing == nil, "filled from there on")
    part.begin = 20
    let player = AVPlayer(url: try await part.serve())
    player.volume = 0
    let since = Date()
    while player.currentItem?.status != .readyToPlay, Date().timeIntervalSince(since) < 5 { try await Task.sleep(for: .milliseconds(20)) }
    print("  ready from the middle after \(Date().timeIntervalSince(since))s")
    expect(player.currentItem?.status == .readyToPlay, "ready without the beginning")
    await player.seek(to: CMTime(seconds: 20, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    player.play()
    try await Task.sleep(for: .seconds(2))
    expect(player.currentTime().seconds > 20.8, "plays from there, at \(player.currentTime().seconds)")
    player.replaceCurrentItem(with: nil)
    part.stop()
}

// 2. The stream: a start mid-cluster, a seek that cuts one off, then the rest.
let stream = try HighResStream(height: 2160) { print("  \($0)") }
for file in [video, audio] {
    let parser = WebMParser()
    var size = 0
    var times: [Int] = []
    parser.onHead = { size = $0.fileSize }
    parser.onCluster = { times.append($0[0].time) }
    parser.append(file, starts: true)
    expect(size > 0 && times.count > 3, "file size \(size), \(times.count) segments")
    stream.addIndex(fileSize: size, times: times)
}
let starts = clusters(video)
let headEnd = starts[0]
func send(_ range: Range<Int>, _ first: Bool = true) {
    stream.add(track: 1, mime: "video/webm; codecs=\"vp09.00.51.08.01.01.01.01.00\"", data: video.subdata(in: range), starts: first)
}
send(starts[1] + 500..<starts[1] + 9_000)
send(0..<headEnd)
send(starts[0]..<starts[0] + 50_000)
let cutAt = starts.count / 2
for i in cutAt..<starts.count { send(starts[i]..<(i + 1 < starts.count ? starts[i + 1] : video.count)) }
stream.add(track: 0, mime: "audio/webm; codecs=\"opus\"", data: audio, starts: true)
var state = stream.state(from: 0, ahead: 40_000)
expect(state.hasHeads && state.missing == 0, "the cut-off first segment is missing, got \(String(describing: state.missing))")
let url = try await stream.serve()
let player = AVPlayer(url: url)
player.volume = 0
let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
player.currentItem?.add(output)
player.play()
// Longer than AVPlayer waits for a silent server.
try await Task.sleep(for: .seconds(9))
expect(player.currentTime().seconds < 0.5, "waits for what hasn't come")
expect(stream.state(from: nil, ahead: 40_000).waiting > 0, "a request waits")
for i in 0..<cutAt { send(starts[i]..<starts[i + 1]) }
state = stream.state(from: 0, ahead: 40_000)
expect(state.missing == nil, "all there, missing \(String(describing: state.missing))")
try await Task.sleep(for: .seconds(8))
let item = player.currentItem!
let played = player.currentTime().seconds
expect(played > 5, "played to \(played), \(String(describing: item.error))")
expect(output.copyPixelBuffer(forItemTime: item.currentTime(), itemTimeForDisplay: nil) != nil, "a picture")
expect(item.presentationSize == CGSize(width: 3840, height: 2160), "4K, got \(item.presentationSize)")
let duration = item.duration.seconds
expect(abs(duration - 47) < 0.3, "47 s long, got \(duration)")

/// How many frames the picture is off from the player's clock.
func offset() -> Int? {
    let time = item.currentTime()
    var shown = CMTime.zero
    guard let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &shown) else { return nil }
    CVPixelBufferLockBaseAddress(buffer, .readOnly)
    defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
    let row = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) * 1_000 + 1_900
    let luma = Int(CVPixelBufferGetBaseAddressOfPlane(buffer, 0)!.load(fromByteOffset: row, as: UInt8.self)) - 16
    let wanted = Int((time.seconds * 30).rounded(.down)) % 200
    return ((luma - wanted) + 300) % 200 - 100
}
expect(abs(offset() ?? 99) <= 3, "right frame while playing, off by \(String(describing: offset()))")
// Just after a keyframe, just before one, on the grid, backwards, and near the end.
for time in [26.0, 34.6, 18.0, 5.9, 12.1, 40.5] {
    await player.seek(to: CMTime(seconds: time, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    try await Task.sleep(for: .seconds(1.5))
    let off = offset()
    expect(player.currentTime().seconds > time + 0.5, "plays after a seek to \(time), at \(player.currentTime().seconds)")
    expect(abs(off ?? 99) <= 3, "right frame after a seek to \(time), off by \(String(describing: off))")
}
try await Task.sleep(for: .seconds(6))
expect(player.currentTime().seconds > 46.5, "plays to the end, at \(player.currentTime().seconds)")
let log = item.accessLog()?.events.last
expect(item.errorLog() == nil, "no stream errors: \(item.errorLog()?.events.map { $0.errorComment ?? "" } ?? [])")
expect((log?.numberOfDroppedVideoFrames ?? 0) == 0, "no dropped frames")
player.replaceCurrentItem(with: nil)
stream.stop()
print(failures == 0 ? "remux: ok" : "remux: \(failures) FAILED")
exit(failures == 0 ? 0 : 1)
