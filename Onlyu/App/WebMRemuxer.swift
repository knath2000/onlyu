import Foundation

/// What a WebM or MP4 header says about its one track.
struct WebMHead: Equatable {
    var codec = ""
    var codecPrivate = Data()
    var width = 0
    var height = 0
    var channels = 2
    var sampleRate = 48_000
    /// Milliseconds, like every time here.
    var duration = 0
    /// The WebM file's size, which tells the page's formats apart. For MP4 it is `MP4Parser.key`.
    var fileSize = 0
    /// The header itself if it is MP4, which AVPlayer takes as it is.
    var mp4: Data?
    /// Where each segment starts. The page's header comes without it (`HighResStream.addIndex`).
    var cues: [Int] = []

    var isVideo: Bool { width > 0 }
}

struct WebMFrame {
    var time: Int
    var isKey: Bool
    var data: Data
}

/// Reads the WebM that YouTube's page appends to one media buffer, in whatever pieces it comes.
/// Only what YouTube uses: one track, no lacing, millisecond times.
final class WebMParser {
    var onHead: ((WebMHead) -> Void)?
    /// A whole cluster's frames.
    var onCluster: (([WebMFrame]) -> Void)?

    private var pending = Data()
    /// False until something recognisable starts, e.g. when the first piece is mid-cluster.
    private var inStep = false
    private var head: WebMHead?
    private var headSent = false

    private enum ID {
        static let ebml = 0x1A45DFA3, segment = 0x18538067, info = 0x1549A966, tracks = 0x1654AE6B
        static let cues = 0x1C53BB6B, cluster = 0x1F43B675
        /// With seek head, void, checksum, tags, chapters and attachments, which are skipped.
        static let known: Set<Int> = [ebml, info, tracks, cues, cluster, 0x114D9B74, 0xEC, 0xBF, 0x1254C367,
                                      0x1043A770, 0x1941A469]
    }

    /// `starts`: the first piece of what the page appended. After a seek the page leaves a cluster
    /// unfinished and starts another.
    func append(_ data: Data, starts: Bool) {
        if starts, data.count >= 4 {
            let id = data.prefix(4).reduce(0) { $0 << 8 | Int($1) }
            if id == ID.ebml || id == ID.cluster {
                pending.removeAll()
                inStep = true
            }
        }
        guard inStep else { return }
        pending.append(data)
        var at = pending.startIndex
        while let (id, size, body) = element(pending, at) {
            if id == ID.segment {
                head?.fileSize = size ?? 0
                at = body
                continue
            }
            guard let size, ID.known.contains(id) else {
                // An unknown size or element: wait for the next recognisable start.
                inStep = false
                pending.removeAll()
                return
            }
            guard body + size <= pending.endIndex else { break }
            read(id, pending.subdata(in: body..<(body + size)))
            at = body + size
        }
        if at > pending.startIndex { pending = Data(pending[at...]) }
    }

    private func read(_ id: Int, _ data: Data) {
        switch id {
        case ID.ebml:
            head = WebMHead()
            headSent = false
        case ID.info:
            var scale = 1_000_000
            var duration = 0.0
            children(data) { id, value in
                if id == 0x2AD7B1 { scale = Self.integer(value) }
                if id == 0x4489 { duration = Self.float(value) }
            }
            head?.duration = Int(duration * Double(scale) / 1_000_000)
        case ID.tracks:
            readTrack(data)
            sendHead()
        case ID.cluster:
            sendHead()
            readCluster(data)
        default: break
        }
    }

    private func sendHead() {
        guard let head, !headSent, !head.codec.isEmpty else { return }
        headSent = true
        onHead?(head)
    }

    private func readTrack(_ data: Data) {
        children(data) { id, entry in
            guard id == 0xAE else { return }
            children(entry) { id, value in
                switch id {
                case 0x86: self.head?.codec = String(decoding: value, as: UTF8.self)
                case 0x63A2: self.head?.codecPrivate = value
                case 0xE0:
                    self.children(value) { id, value in
                        if id == 0xB0 { self.head?.width = Self.integer(value) }
                        if id == 0xBA { self.head?.height = Self.integer(value) }
                    }
                case 0xE1:
                    self.children(value) { id, value in
                        if id == 0x9F { self.head?.channels = Self.integer(value) }
                        if id == 0xB5 { self.head?.sampleRate = Int(Self.float(value)) }
                    }
                default: break
                }
            }
        }
    }

    private func readCluster(_ data: Data) {
        var base = 0
        var frames: [WebMFrame] = []
        func block(_ value: Data, isKey: Bool?) {
            guard let (_, length) = number(value, value.startIndex, keepMarker: false) else { return }
            let at = value.startIndex + length
            guard at + 3 <= value.endIndex else { return }
            let offset = Int(Int16(bitPattern: UInt16(value[at]) << 8 | UInt16(value[at + 1])))
            frames.append(WebMFrame(time: base + offset, isKey: isKey ?? (value[at + 2] & 0x80 != 0),
                                    data: Data(value[(at + 3)...])))
        }
        children(data) { id, value in
            switch id {
            case 0xE7: base = Self.integer(value)
            case 0xA3: block(value, isKey: nil)
            case 0xA0:
                var body: Data?
                var refers = false
                self.children(value) { id, value in
                    if id == 0xA1 { body = value }
                    if id == 0xFB { refers = true }
                }
                if let body { block(body, isKey: !refers) }
            default: break
            }
        }
        if !frames.isEmpty { onCluster?(frames) }
    }

    // MARK: EBML

    private func children(_ data: Data, _ body: (Int, Data) -> Void) {
        var at = data.startIndex
        while let (id, size, start) = element(data, at), let size, start + size <= data.endIndex {
            body(id, data[start..<(start + size)])
            at = start + size
        }
    }

    /// Its ID, its size (nil if unknown) and where its content starts.
    private func element(_ data: Data, _ at: Int) -> (Int, Int?, Int)? {
        guard let (id, idLength) = number(data, at, keepMarker: true),
              let (size, sizeLength) = number(data, at + idLength, keepMarker: false) else { return nil }
        let unknown = size == (1 << (7 * sizeLength)) - 1
        return (id, unknown ? nil : size, at + idLength + sizeLength)
    }

    private func number(_ data: Data, _ at: Int, keepMarker: Bool) -> (Int, Int)? {
        guard at < data.endIndex, data[at] != 0 else { return nil }
        let length = data[at].leadingZeroBitCount + 1
        guard at + length <= data.endIndex else { return nil }
        var value = Int(data[at])
        if !keepMarker { value &= (1 << (8 - length)) - 1 }
        for i in 1..<max(1, length) { value = value << 8 | Int(data[at + i]) }
        return (value, length)
    }

    private static func integer(_ data: Data) -> Int { data.reduce(0) { $0 << 8 | Int($1) } }

    private static func float(_ data: Data) -> Double {
        let bits = data.reduce(UInt64(0)) { $0 << 8 | UInt64($1) }
        return data.count == 4 ? Double(Float(bitPattern: UInt32(truncatingIfNeeded: bits))) : Double(bitPattern: bits)
    }
}

/// Writes the fragmented MP4 that AVPlayer takes for VP9 and Opus.
enum FragmentedMP4 {
    /// Video keeps WebM's milliseconds. Opus counts in 48 kHz samples.
    static func timescale(_ head: WebMHead) -> Int { head.isVideo ? 1_000 : 48_000 }

    /// `codec` is the page's own string, e.g. "vp09.02.51.10.01.09.16.09.00".
    static func header(_ head: WebMHead, codec: String) -> Data {
        let scale = timescale(head)
        let matrix = join(u32(0x10000), zeros(12), u32(0x10000), zeros(12), u32(0x40000000))
        let mvhd = full("mvhd", 0, 0, join(zeros(8), u32(1_000), u32(0), u32(0x10000), u16(0x100), zeros(10),
                                           matrix, zeros(24), u32(2)))
        let tkhd = full("tkhd", 0, 3, join(zeros(8), u32(1), zeros(4), u32(0), zeros(8), zeros(4),
                                           u16(head.isVideo ? 0 : 0x100), zeros(2), matrix,
                                           u32(head.width << 16), u32(head.height << 16)))
        let mdhd = full("mdhd", 0, 0, join(zeros(8), u32(scale), u32(0), u16(0x55C4), zeros(2)))
        let hdlr = full("hdlr", 0, 0, join(zeros(4), Data((head.isVideo ? "vide" : "soun").utf8), zeros(12), Data([0])))
        let media = head.isVideo ? full("vmhd", 0, 1, zeros(8)) : full("smhd", 0, 0, zeros(4))
        let dinf = box("dinf", full("dref", 0, 0, u32(1) + full("url ", 0, 1, Data())))
        let entry = head.isVideo ? vp9Entry(head, codec) : opusEntry(head)
        let stbl = box("stbl", join(full("stsd", 0, 0, u32(1) + entry), full("stts", 0, 0, u32(0)),
                                    full("stsc", 0, 0, u32(0)), full("stsz", 0, 0, u32(0) + u32(0)),
                                    full("stco", 0, 0, u32(0))))
        let trak = box("trak", tkhd + box("mdia", join(mdhd, hdlr, box("minf", join(media, dinf, stbl)))))
        let mvex = box("mvex", full("trex", 0, 0, join(u32(1), u32(1), u32(0), u32(0), u32(0))))
        return box("ftyp", join(Data("iso6".utf8), u32(0), Data("iso6cmfcmp41".utf8))) + box("moov", join(mvhd, trak, mvex))
    }

    /// `start`: its place in the track's own timescale. `end`: when the next segment starts, in
    /// milliseconds, for the last frame's length.
    static func segment(_ head: WebMHead, number: Int, frames: [WebMFrame], start: Int, end: Int) -> Data {
        var entries = Data()
        for (index, frame) in frames.enumerated() {
            let length: Int
            if head.isVideo {
                length = max(1, (index + 1 < frames.count ? frames[index + 1].time : end) - frame.time)
            } else {
                length = opusSamples(frame.data)
            }
            entries += join(u32(length), u32(frame.data.count),
                            u32(!head.isVideo || frame.isKey ? 0x02000000 : 0x01010000))
        }
        func moof(_ offset: Int) -> Data {
            // Data offset, then each frame's length, size and flags.
            let trun = full("trun", 0, 0x000701, join(u32(frames.count), u32(offset), entries))
            let traf = box("traf", join(full("tfhd", 0, 0x020000, u32(1)), full("tfdt", 1, 0, u64(start)), trun))
            return box("moof", full("mfhd", 0, 0, u32(number + 1)) + traf)
        }
        var out = moof(moof(0).count + 8)
        let size = frames.reduce(8) { $0 + $1.data.count }
        out.reserveCapacity(out.count + size)
        out += u32(size) + Data("mdat".utf8)
        for frame in frames { out += frame.data }
        return out
    }

    /// From the packet's first byte (RFC 6716, 3.1).
    static func opusSamples(_ packet: Data) -> Int {
        guard let toc = packet.first else { return 960 }
        let config = Int(toc >> 3)
        let one: Int
        switch config {
        case 0..<12: one = [480, 960, 1_920, 2_880][config % 4]
        case 12..<16: one = [480, 960][config % 2]
        default: one = [120, 240, 480, 960][config % 4]
        }
        switch toc & 3 {
        case 0: return one
        case 1, 2: return one * 2
        default: return one * Int((packet.dropFirst().first ?? 1) & 0x3F)
        }
    }

    private static func vp9Entry(_ head: WebMHead, _ codec: String) -> Data {
        // Profile, level, depth, chroma, primaries, transfer, matrix, full range; the tail may be left out.
        let given = codec.split(separator: ".").dropFirst().map { Int($0) ?? 0 }
        let defaults = [0, 51, 8, 1, 1, 1, 1, 0]
        let v = defaults.indices.map { $0 < given.count ? given[$0] : defaults[$0] }
        let bytes = v.map { UInt8($0) }
        let vpcC = full("vpcC", 1, 0, Data([bytes[0], bytes[1], bytes[2] << 4 | bytes[3] << 1 | bytes[7],
                                           bytes[4], bytes[5], bytes[6], 0, 0]))
        let colr = box("colr", join(Data("nclx".utf8), u16(v[4]), u16(v[5]), u16(v[6]), Data([bytes[7] << 7])))
        return box("vp09", join(zeros(6), u16(1), zeros(16), u16(head.width), u16(head.height),
                                u32(0x480000), u32(0x480000), zeros(4), u16(1), zeros(32), u16(0x18), u16(0xFFFF),
                                vpcC, colr))
    }

    private static func opusEntry(_ head: WebMHead) -> Data {
        // OpusHead: magic (8), version, channels, pre-skip, rate, gain, mapping; the last four little-endian.
        let p = [UInt8](head.codecPrivate)
        let rest = p.count >= 19 ? [p[11], p[10], p[15], p[14], p[13], p[12], p[17], p[16], 0]
                                 : [1, 56, 0, 0, 0xBB, 0x80, 0, 0, 0]
        let dOps = Data([0, UInt8(head.channels)] + rest)
        return box("Opus", join(zeros(6), u16(1), zeros(8), u16(head.channels), u16(16), zeros(4),
                                u32(48_000 << 16), box("dOps", dOps)))
    }

    private static func join(_ parts: Data...) -> Data { parts.reduce(into: Data()) { $0.append($1) } }
    private static func box(_ type: String, _ body: Data) -> Data { u32(body.count + 8) + Data(type.utf8) + body }
    private static func full(_ type: String, _ version: Int, _ flags: Int, _ body: Data) -> Data {
        box(type, u32(version << 24 | flags) + body)
    }
    private static func zeros(_ count: Int) -> Data { Data(count: count) }
    private static func u16(_ v: Int) -> Data { Data([UInt8(v >> 8 & 0xFF), UInt8(v & 0xFF)]) }
    private static func u32(_ v: Int) -> Data { Data([UInt8(v >> 24 & 0xFF), UInt8(v >> 16 & 0xFF), UInt8(v >> 8 & 0xFF), UInt8(v & 0xFF)]) }
    private static func u64(_ v: Int) -> Data { u32(v >> 32) + u32(v & 0xFFFFFFFF) }
}
