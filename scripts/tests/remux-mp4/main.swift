// Mac check for the page's H.264: MP4 pieces as the page appends them, a start in the middle, a seek that
// cuts a fragment off, and both kinds of sound. Each frame's brightness is its number.
// Run: scripts/tests/remux-mp4/run.sh
import AVFoundation

let folder = URL(fileURLWithPath: CommandLine.arguments[1])
let video = try Data(contentsOf: folder.appendingPathComponent("v.mp4"))
let opus = try Data(contentsOf: folder.appendingPathComponent("a.webm"))
let aac = try Data(contentsOf: folder.appendingPathComponent("a.mp4"))
var failures = 0
setbuf(stdout, nil)
func expect(_ ok: Bool, _ what: String) {
    if !ok { failures += 1; print("FAILED: \(what)") }
}

/// The boxes at the top: name, range.
func boxes(_ data: Data) -> [(name: String, range: Range<Int>)] {
    var found: [(String, Range<Int>)] = []
    var at = 0
    while at + 8 <= data.count {
        let size = data[at..<(at + 4)].reduce(0) { $0 << 8 | Int($1) }
        guard size >= 8, at + size <= data.count else { break }
        found.append((String(decoding: data[(at + 4)..<(at + 8)], as: UTF8.self), at..<(at + size)))
        at += size
    }
    return found
}

/// The header, and each fragment with the data that follows it, as the page appends them: without the index.
func parts(_ data: Data) -> (head: Data, fragments: [Data]) {
    let all = boxes(data)
    let head = all.filter { $0.name == "ftyp" || $0.name == "moov" }.reduce(Data()) { $0 + data[$1.range] }
    let fragments = all.indices.filter { all[$0].name == "moof" }.map { data.subdata(in: all[$0].range.lowerBound..<all[$0 + 1].range.upperBound) }
    return (head, fragments)
}

/// The index as media-tap.js reads it.
func index(_ data: Data) -> [Int] {
    let box = data.subdata(in: boxes(data).first { $0.name == "sidx" }!.range)
    func u32(_ at: Int) -> Int { box[at..<(at + 4)].reduce(0) { $0 << 8 | Int($1) } }
    let scale = u32(16), long = box[8] == 1
    var time = long ? u32(20) << 32 | u32(24) : u32(20)
    var times: [Int] = []
    for at in stride(from: long ? 40 : 32, to: box.count, by: 12) {
        times.append(Int((Double(time) * 1_000 / Double(scale)).rounded()))
        time += u32(at + 4)
    }
    return times
}

let (head, fragments) = parts(video)
let times = index(video)
expect(fragments.count == 6 && times.count == 6, "6 fragments, got \(fragments.count) and \(times)")
expect(MP4Parser.key(Data("foobar".utf8)) == 1 << 40 + 0xBF9CF968, "the name media-tap.js gives a file")

// 1. Any piece size gives the same header and fragments.
for size in [700, 65_537, 9_000_000] {
    let parser = MP4Parser()
    var heads: [WebMHead] = []
    var found: [Int] = []
    var bytes = 0
    parser.onHead = { heads.append($0) }
    parser.onFragment = { found.append($0); bytes += $1.count }
    for part in [head] + fragments {
        for at in stride(from: 0, to: part.count, by: size) {
            parser.append(part.subdata(in: at..<min(at + size, part.count)), starts: at == 0)
        }
    }
    expect(heads.count == 1 && heads[0].codec == "avc1" && heads[0].width == 1920 && heads[0].height == 1080, "header \(heads)")
    expect(heads.first?.fileSize == MP4Parser.key(head) && heads.first?.mp4 == head, "its name and itself")
    expect(zip(found, times).allSatisfy { abs($0 - $1) <= 1 } && found.count == 6, "times \(found), index \(times)")
    expect(bytes == fragments.reduce(0) { $0 + $1.count }, "nothing lost")
}

func play(_ sound: String, from begin: Double) async throws {
    let stream = try HighResStream(height: 1080) { print("  \($0)") }
    stream.addIndex(fileSize: MP4Parser.key(head), times: times)
    if sound == "opus" {
        let parser = WebMParser()
        var size = 0
        var starts: [Int] = []
        parser.onHead = { size = $0.fileSize }
        parser.onCluster = { starts.append($0[0].time) }
        parser.append(opus, starts: true)
        stream.addIndex(fileSize: size, times: starts)
        stream.add(track: 0, mime: "audio/webm; codecs=\"opus\"", data: opus, starts: true)
    } else {
        let (head, fragments) = parts(aac)
        stream.addIndex(fileSize: MP4Parser.key(head), times: index(aac))
        for part in [head] + fragments { stream.add(track: 0, mime: "audio/mp4; codecs=\"mp4a.40.2\"", data: part, starts: true) }
    }
    func send(_ part: Data) { stream.add(track: 1, mime: "video/mp4; codecs=\"avc1.640028\"", data: part, starts: true) }
    send(head)
    let first = (times.firstIndex { Double($0) > begin * 1_000 } ?? times.count) - 1
    // A seek cut this one off.
    send(fragments[first].prefix(fragments[first].count / 2))
    expect(stream.state(from: Int(begin * 1_000), ahead: 30_000).missing == times[first], "the cut-off one is missing")
    for part in fragments[first...] { send(part) }
    let state = stream.state(from: Int(begin * 1_000), ahead: 30_000)
    expect(state.hasHeads && state.reachesEnd && state.size == "1920x1080", "\(sound): filled to the end, \(state)")
    expect(stream.takenHeight == 1080, "in 1080p")
    stream.begin = begin
    let player = AVPlayer(url: try await stream.serve())
    player.volume = 0
    let output = AVPlayerItemVideoOutput(pixelBufferAttributes: [
        kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange])
    let item = player.currentItem!
    item.add(output)
    let since = Date()
    while item.status == .unknown, Date().timeIntervalSince(since) < 5 { try await Task.sleep(for: .milliseconds(20)) }
    expect(item.status == .readyToPlay, "\(sound): ready, \(String(describing: item.error))")
    let captions = try await item.asset.loadMediaSelectionGroup(for: .legible)?.options.filter { $0.mediaType == .closedCaption }.map(\.displayName) ?? []
    // The system may add its own transcription, which is real.
    expect(captions.isEmpty, "no captions that aren't there: \(captions)")
    print("  \(sound) ready after \(Date().timeIntervalSince(since))s")
    func check(_ what: String) {
        let time = item.currentTime()
        var shown = CMTime.zero
        guard let buffer = output.copyPixelBuffer(forItemTime: time, itemTimeForDisplay: &shown) else { return expect(false, "\(what): a picture") }
        CVPixelBufferLockBaseAddress(buffer, .readOnly)
        defer { CVPixelBufferUnlockBaseAddress(buffer, .readOnly) }
        let row = CVPixelBufferGetBytesPerRowOfPlane(buffer, 0) * 500 + 900
        let luma = Int(CVPixelBufferGetBaseAddressOfPlane(buffer, 0)!.load(fromByteOffset: row, as: UInt8.self)) - 16
        let off = (luma - Int((time.seconds * 30).rounded(.down)) % 200 + 300) % 200 - 100
        expect(abs(off) <= 3, "\(what): right frame, off by \(off)")
    }
    await player.seek(to: CMTime(seconds: begin, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
    player.play()
    try await Task.sleep(for: .seconds(2))
    expect(player.currentTime().seconds > begin + 0.8, "\(sound): plays from \(begin), at \(player.currentTime().seconds)")
    check("\(sound) start")
    if first > 0 {
        for part in fragments[..<first] { send(part) }
        expect(stream.state(from: 0, ahead: 30_000).missing == nil, "the beginning came too")
    }
    for time in [10.4, 4.2, 24.7] {
        await player.seek(to: CMTime(seconds: time, preferredTimescale: 600), toleranceBefore: .zero, toleranceAfter: .zero)
        try await Task.sleep(for: .seconds(1.5))
        expect(player.currentTime().seconds > time + 0.5, "\(sound): plays after a seek to \(time), at \(player.currentTime().seconds)")
        check("\(sound) \(time)")
    }
    expect(abs(item.duration.seconds - 30) < 0.3, "30 s long, got \(item.duration.seconds)")
    try await Task.sleep(for: .seconds(4.5))
    expect(player.currentTime().seconds > 29.5, "\(sound): to the end, at \(player.currentTime().seconds)")
    expect(item.errorLog() == nil, "no stream errors: \(item.errorLog()?.events.map { $0.errorComment ?? "" } ?? [])")
    player.replaceCurrentItem(with: nil)
    stream.stop()
}
try await play("opus", from: 0)
try await play("aac", from: 15)
print(failures == 0 ? "remux-mp4: ok" : "remux-mp4: \(failures) FAILED")
exit(failures == 0 ? 0 : 1)
