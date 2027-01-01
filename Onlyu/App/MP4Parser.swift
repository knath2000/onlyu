import Foundation

/// Reads the MP4 that YouTube's page appends to one media buffer, in whatever pieces it comes: the
/// header, then fragments. Videos without a VP9 version come like this. AVPlayer takes both as they are.
final class MP4Parser {
    var onHead: ((WebMHead) -> Void)?
    /// Where a fragment starts, in milliseconds, and the fragment with its data.
    var onFragment: ((Int, Data) -> Void)?

    private var pending = Data()
    /// False until something recognisable starts, e.g. when the first piece is mid-fragment.
    private var inStep = false
    private var fileType = Data()
    private var fragment: (time: Int, data: Data)?
    private var timescale = 0

    /// Names a file by its header, as media-tap.js does for the index that it finds behind one. FNV-1a, in
    /// a range that no file size reaches, since WebM files go by theirs.
    static func key(_ head: Data) -> Int {
        1 << 40 + Int(head.reduce(UInt32(0x811C9DC5)) { ($0 ^ UInt32($1)) &* 0x01000193 })
    }

    /// `starts`: the first piece of what the page appended. After a seek the page leaves a fragment
    /// unfinished and starts another.
    func append(_ data: Data, starts: Bool) {
        if starts, let (name, _) = box(data, data.startIndex), name == "ftyp" || name == "moof" {
            pending.removeAll()
            fragment = nil
            inStep = true
        }
        guard inStep else { return }
        pending.append(data)
        var at = pending.startIndex
        while let (name, size) = box(pending, at) {
            guard size >= 8, ["ftyp", "moov", "moof", "mdat", "sidx", "styp", "free", "emsg"].contains(name) else {
                // Out of step: wait for the next recognisable start.
                inStep = false
                pending.removeAll()
                return
            }
            guard at + size <= pending.endIndex else { break }
            read(name, Data(pending[at..<(at + size)]))
            at += size
        }
        if at > pending.startIndex { pending = Data(pending[at...]) }
    }

    private func read(_ name: String, _ data: Data) {
        switch name {
        case "ftyp": fileType = data
        case "moov": readHead(data)
        case "moof":
            fragment = nil
            guard timescale > 0, let time = find(data, ["traf", "tfdt"]), time.count >= 8 else { return }
            let ticks = time[0] == 1 && time.count >= 12 ? integer(time, 4, 8) : integer(time, 4, 4)
            fragment = (milliseconds(ticks), data)
        case "mdat":
            guard let fragment else { return }
            self.fragment = nil
            onFragment?(fragment.time, fragment.data + data)
        default: break
        }
    }

    private func readHead(_ data: Data) {
        guard let media = find(data, ["trak", "mdia", "mdhd"]), media.count >= 24,
              let entries = find(data, ["trak", "mdia", "minf", "stbl", "stsd"]), let (codec, _) = box(entries, 8) else { return }
        let long = media[0] == 1 && media.count >= 32
        timescale = integer(media, long ? 20 : 12, 4)
        guard timescale > 0 else { return }
        var head = WebMHead()
        head.codec = codec
        head.duration = milliseconds(long ? integer(media, 24, 8) : integer(media, 16, 4))
        // Behind the entry's own 8 bytes; only pictures have a size there.
        if codec.hasPrefix("avc"), entries.count >= 44 {
            head.width = integer(entries, 40, 2)
            head.height = integer(entries, 42, 2)
        }
        let file = fileType + data
        head.mp4 = file
        head.fileSize = Self.key(file)
        onHead?(head)
    }

    private func milliseconds(_ ticks: Int) -> Int { Int((Double(ticks) * 1_000 / Double(timescale)).rounded()) }

    // MARK: Boxes

    /// Its name and whole size.
    private func box(_ data: Data, _ at: Int) -> (String, Int)? {
        guard at + 8 <= data.endIndex else { return nil }
        return (String(decoding: data[(at + 4)..<(at + 8)], as: UTF8.self), integer(data, at - data.startIndex, 4))
    }

    /// What the box at the end of `path` holds, looking inside `data`, a whole box.
    private func find(_ data: Data, _ path: [String]) -> Data? {
        guard let wanted = path.first else { return Data(data.dropFirst(8)) }
        var at = data.startIndex + 8
        while let (name, size) = box(data, at), size >= 8, at + size <= data.endIndex {
            if name == wanted { return find(Data(data[at..<(at + size)]), Array(path.dropFirst())) }
            at += size
        }
        return nil
    }

    private func integer(_ data: Data, _ offset: Int, _ count: Int) -> Int {
        data[(data.startIndex + offset)..<(data.startIndex + offset + count)].reduce(0) { $0 << 8 | Int($1) }
    }
}
