#if ONLYU_NATIVE_VIDEO_SPIKE
import Foundation

/// Serves the synthetic VP9 clips of Test V as one long HLS stream, to this device only.
/// A 16 s clip is repeated by moving its segments' timestamps, so a 5 minute run needs no 5 minute
/// file. See docs/TESTING.md §54.
final class LoopbackClipServer: @unchecked Sendable {
    struct Clip {
        let name: String
        let width: Int
        let height: Int
        let fps: Int
        let bandwidth: Int
        let codec: String

        static let all = [
            Clip(name: "1440p60", width: 2560, height: 1440, fps: 60, bandwidth: 18_000_000, codec: "vp09.00.50.08"),
            Clip(name: "2160p30", width: 3840, height: 2160, fps: 30, bandwidth: 24_000_000, codec: "vp09.00.50.08"),
            Clip(name: "2160p60", width: 3840, height: 2160, fps: 60, bandwidth: 40_000_000, codec: "vp09.00.51.08")
        ]
    }

    static let segmentSeconds = 2
    static let segmentsPerClip = 8

    private let clip: Clip
    private let loops: Int
    private let file: (String) -> URL?
    private var server: LoopbackServer?

    /// `file` finds a clip file by its name, e.g. "vp9-2160p30-0.m4s".
    init(clip: Clip, seconds: Int, file: @escaping (String) -> URL?) {
        self.clip = clip
        self.file = file
        loops = max(1, seconds / (Self.segmentSeconds * Self.segmentsPerClip))
    }

    /// The stream's address once the listener is up.
    func start() async throws -> URL {
        let server = LoopbackServer { [weak self] name, reply in reply(self?.content(for: name)) }
        self.server = server
        return try await server.start().appendingPathComponent("master.m3u8")
    }

    func stop() { server?.stop() }

    // MARK: Content

    private func content(for name: String) -> LoopbackServer.Content? {
        let playlist = "application/vnd.apple.mpegurl"
        switch name {
        case "master.m3u8":
            return .init(type: playlist, data: Data("""
            #EXTM3U
            #EXT-X-VERSION:7
            #EXT-X-INDEPENDENT-SEGMENTS
            #EXT-X-STREAM-INF:BANDWIDTH=\(clip.bandwidth),CODECS="\(clip.codec)",RESOLUTION=\(clip.width)x\(clip.height),FRAME-RATE=\(clip.fps),VIDEO-RANGE=SDR
            media.m3u8

            """.utf8))
        case "media.m3u8":
            var text = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:\(Self.segmentSeconds)\n" +
                "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI=\"init.mp4\"\n"
            for index in 0..<(loops * Self.segmentsPerClip) {
                text += "#EXTINF:\(Self.segmentSeconds).0,\nseg-\(index).m4s\n"
            }
            return .init(type: playlist, data: Data((text + "#EXT-X-ENDLIST\n").utf8))
        case "init.mp4":
            return load("vp9-\(clip.name)-init.mp4").map { .init(type: "video/mp4", data: $0) }
        default:
            guard name.hasPrefix("seg-"), name.hasSuffix(".m4s"),
                  let index = Int(name.dropFirst(4).dropLast(4)),
                  index >= 0, index < loops * Self.segmentsPerClip,
                  let data = load("vp9-\(clip.name)-\(index % Self.segmentsPerClip).m4s") else { return nil }
            let offset = index / Self.segmentsPerClip * Self.segmentsPerClip * Self.segmentSeconds
            return .init(type: "video/mp4", data: Self.shifted(data, seconds: offset))
        }
    }

    private func load(_ name: String) -> Data? {
        file(name).flatMap { try? Data(contentsOf: $0) }
    }

    /// Moves a segment later: `sidx` gives the timescale and holds one time, `tfdt` the other.
    static func shifted(_ data: Data, seconds: Int) -> Data {
        guard seconds > 0 else { return data }
        var data = data
        var timescale = 0
        func number(_ at: Int, _ bytes: Int) -> Int {
            data[at..<(at + bytes)].reduce(0) { $0 << 8 | Int($1) }
        }
        func add(_ at: Int, _ bytes: Int) {
            let value = number(at, bytes) + seconds * timescale
            for i in 0..<bytes { data[at + i] = UInt8(truncatingIfNeeded: value >> (8 * (bytes - 1 - i))) }
        }
        func walk(_ from: Int, _ end: Int) {
            var at = from
            while at + 8 <= end {
                let size = number(at, 4)
                guard size >= 8, at + size <= end else { return }
                let wide = size > 8 && data[at + 8] == 1
                switch String(decoding: data[(at + 4)..<(at + 8)], as: UTF8.self) {
                case "sidx":
                    timescale = number(at + 16, 4)
                    add(at + 20, wide ? 8 : 4)
                case "tfdt": add(at + 12, wide ? 8 : 4)
                case "moof", "traf": walk(at + 8, at + size)
                default: break
                }
                at += size
            }
        }
        walk(0, data.count)
        return data
    }
}
#endif
