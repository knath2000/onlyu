import Foundation

/// One video as an HLS stream on this device, filled from the page's own WebM or MP4 data.
///
/// The file's seek index gives every segment's place at once, so the playlist covers the whole video
/// and AVPlayer can seek anywhere. It has to be exact: AVPlayer goes by the playlist's times, not by
/// those in the segments. A segment that hasn't come yet is waited for. Segments are kept
/// in a temporary folder, which `stop()` removes. Safe to use from any thread.
final class HighResStream: @unchecked Sendable {
    private final class Track {
        let codec: String
        let head: WebMHead
        var frames: [Int: [WebMFrame]] = [:]
        var frameRate = 0.0
        /// What is on disk, and its size.
        var ready: [Int: Int] = [:]
        init(codec: String, head: WebMHead) {
            self.codec = codec
            self.head = head
        }

        func start(_ index: Int) -> Int { head.cues[index] }
        func end(_ index: Int) -> Int {
            index + 1 < head.cues.count ? head.cues[index + 1] : max(head.duration, head.cues[index] + 1)
        }
        func index(at time: Int) -> Int { max(0, (head.cues.firstIndex { $0 > time } ?? head.cues.count) - 1) }
    }

    /// One of the page's media buffers. It makes new ones when it loads the video again.
    private final class Feed {
        let webm = WebMParser()
        let mp4 = MP4Parser()
        var codec = ""
        /// Nil while the page sends something else, e.g. a lower quality.
        var track: Track?
    }

    private struct Waiter {
        let isVideo: Bool
        let index: Int
        let since: Date
        let reply: (LoopbackServer.Content?) -> Void
    }

    private let lock = NSRecursiveLock()
    private var feeds: [Int: Feed] = [:]
    private var indexes: [Int: [Int]] = [:]
    private var video: Track?
    private var audio: Track?
    private var waiters: [Waiter] = []
    private var lastAsked = 0
    private var bytes = 0
    private var received = 0
    private var stopped = false
    private let folder: URL
    /// Only a video of that size is taken: the page starts lower than asked. Nil: the first one that comes.
    private let height: Int?
    /// Seconds. AVPlayer starts here. Without it, it isn't ready until it has the first segment. Set before `serve()`.
    var begin = 0.0
    private let log: (String) -> Void
    private var server: LoopbackServer?

    static let folderPrefix = "highres-"
    /// About 6 minutes at 30 Mbps. Past it, what is furthest from the playhead goes.
    private static let maxBytes = 1_500_000_000

    init(height: Int?, log: @escaping (String) -> Void) throws {
        self.height = height
        self.log = log
        let temporary = FileManager.default.temporaryDirectory
        // Left over if the app was closed mid-video.
        for name in (try? FileManager.default.contentsOfDirectory(atPath: temporary.path)) ?? []
        where name.hasPrefix(Self.folderPrefix) {
            try? FileManager.default.removeItem(at: temporary.appendingPathComponent(name))
        }
        folder = temporary.appendingPathComponent(Self.folderPrefix + UUID().uuidString)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    }

    func serve() async throws -> URL {
        let server = LoopbackServer { [weak self] name, reply in
            guard let self else { return reply(nil) }
            self.content(name, reply)
        }
        self.server = server
        return try await server.start().appendingPathComponent("master.m3u8")
    }

    func stop() {
        lock.lock()
        stopped = true
        let waiting = waiters
        waiters = []
        lock.unlock()
        waiting.forEach { $0.reply(nil) }
        server?.stop()
        try? FileManager.default.removeItem(at: folder)
    }

    // MARK: From the page

    /// `mime` is the media buffer's type; `starts` marks the first piece of an append.
    func add(track id: Int, mime: String, data: Data, starts: Bool) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped else { return }
        received += data.count
        let feed = feeds[id] ?? {
            let feed = Feed()
            let began: (WebMHead) -> Void = { [weak self, weak feed] head in
                if let self, let feed { self.began(feed, head) }
            }
            feed.webm.onHead = began
            feed.mp4.onHead = began
            feed.webm.onCluster = { [weak self, weak feed] frames in
                if let self, let track = feed?.track { self.took(track, frames) }
            }
            feed.mp4.onFragment = { [weak self, weak feed] time, data in
                if let self, let track = feed?.track { self.took(track, time, data) }
            }
            feeds[id] = feed
            return feed
        }()
        feed.codec = Self.codec(mime)
        // The page may change a buffer from one to the other.
        if mime.contains("/mp4") { feed.mp4.append(data, starts: starts) } else { feed.webm.append(data, starts: starts) }
    }

    /// Where the segments of the file with this `WebMHead.fileSize` start. Comes before the file's header.
    func addIndex(fileSize: Int, times: [Int]) {
        lock.lock()
        defer { lock.unlock() }
        indexes[fileSize] = times
    }

    /// As YouTube names it. Wide films are lower than that, and 4:3 ones narrower.
    static func height(_ width: Int, _ height: Int) -> Int {
        let long = max(width, height), short = min(width, height)
        let steps = [(2560, 1440, 2160), (1920, 1080, 1440), (1280, 720, 1080), (854, 480, 720), (640, 360, 480),
                     (426, 240, 360), (256, 144, 240)]
        return steps.first { long > $0.0 || short > $0.1 }?.2 ?? 144
    }

    /// The size being filled, once the page has begun to send one that fits.
    var takenHeight: Int? {
        lock.lock()
        defer { lock.unlock() }
        return video.map { Self.height($0.head.width, $0.head.height) }
    }

    private static func codec(_ mime: String) -> String {
        guard let range = mime.range(of: "codecs=") else { return "" }
        return mime[range.upperBound...].trimmingCharacters(in: CharacterSet(charactersIn: "\"; "))
    }

    private func began(_ feed: Feed, _ given: WebMHead) {
        var head = given
        head.cues = indexes[head.fileSize] ?? []
        let known = head.isVideo ? video : audio
        let fits = head.isVideo
            ? ["V_VP9", "avc1"].contains(head.codec) && (height == nil || Self.height(head.width, head.height) == height)
            : ["A_OPUS", "mp4a"].contains(head.codec)
        if let known {
            // Another bitrate of the same thing fits in; anything else would need a new playlist.
            feed.track = known.head.cues == head.cues && known.head.codec == head.codec && known.head.width == head.width
                && known.head.channels == head.channels && known.head.mp4 == head.mp4 ? known : nil
        } else if fits, !head.cues.isEmpty {
            let track = Track(codec: feed.codec, head: head)
            feed.track = track
            if head.isVideo { video = track } else { audio = track }
            try? (head.mp4 ?? FragmentedMP4.header(head, codec: feed.codec)).write(to: file(head.isVideo, nil))
        } else {
            feed.track = nil
        }
        log("head \(head.codec) \(head.isVideo ? "\(head.width)x\(head.height)" : "\(head.channels)ch") \(feed.codec) " +
            "cues=\(head.cues.count) dur=\(head.duration / 1_000)s taken=\(feed.track != nil ? 1 : 0)")
    }

    private func took(_ track: Track, _ frames: [WebMFrame]) {
        let head = track.head
        if track.frameRate == 0, frames.count > 5 {
            track.frameRate = Double(frames.count - 1) * 1_000 / Double(max(1, frames[frames.count - 1].time - frames[0].time))
        }
        var touched: Set<Int> = []
        for frame in frames {
            let index = track.index(at: frame.time)
            guard track.ready[index] == nil else { continue }
            track.frames[index, default: []].append(frame)
            touched.insert(index)
        }
        for index in touched.sorted() {
            var list = (track.frames[index] ?? []).sorted { $0.time < $1.time }
            list = list.enumerated().filter { $0.offset == 0 || list[$0.offset - 1].time != $0.element.time }.map(\.element)
            track.frames[index] = list
            guard let first = list.first, let last = list.last else { continue }
            let usual = list.count > 1 ? (last.time - first.time) / (list.count - 1) : 40
            let slack = max(100, usual * 5 / 2)
            guard first.time <= track.start(index) + slack, last.time >= track.end(index) - slack,
                  !head.isVideo || first.isKey else { continue }
            let data = FragmentedMP4.segment(head, number: index, frames: list, start: Self.start(head, list),
                                             end: max(track.end(index), last.time + 1))
            track.frames[index] = nil
            keep(data, index, track)
        }
        makeRoom()
        // A seek leaves unfinished ones behind.
        while track.frames.count > 4, let far = track.frames.keys.min() { track.frames[far] = nil }
        answerWaiters()
    }

    /// A whole MP4 fragment, which is one segment.
    private func took(_ track: Track, _ time: Int, _ data: Data) {
        // The index and the fragment may round differently.
        let index = track.index(at: time + 20)
        guard track.ready[index] == nil, abs(track.start(index) - time) <= 100 else { return }
        keep(data, index, track)
        makeRoom()
        answerWaiters()
    }

    private func keep(_ data: Data, _ index: Int, _ track: Track) {
        do { try data.write(to: file(track.head.isVideo, index)) } catch {
            return log("couldn't keep a segment: \(error.localizedDescription)")
        }
        bytes += data.count
        track.ready[index] = data.count
    }

    /// Video keeps WebM's milliseconds. Audio is counted in packets, so that segments join without a
    /// click: WebM rounds.
    private static func start(_ head: WebMHead, _ frames: [WebMFrame]) -> Int {
        guard let first = frames.first else { return 0 }
        guard !head.isVideo else { return first.time }
        let samples = FragmentedMP4.opusSamples(first.data)
        return Int((Double(first.time) * 48 / Double(samples)).rounded()) * samples
    }

    private func makeRoom() {
        while bytes > Self.maxBytes, let video,
              let far = video.ready.max(by: { abs(video.start($0.key) - lastAsked) < abs(video.start($1.key) - lastAsked) }) {
            video.ready[far.key] = nil
            bytes -= far.value
            try? FileManager.default.removeItem(at: file(true, far.key))
        }
    }

    // MARK: To the player

    private func content(_ name: String, _ reply: @escaping (LoopbackServer.Content?) -> Void) {
        lock.lock()
        defer { lock.unlock() }
        guard !stopped, let video, let audio else { return reply(nil) }
        let head = video.head
        let playlist = "application/vnd.apple.mpegurl"
        switch name {
        case "master.m3u8":
            // "Opus" with a capital: AVPlayer refuses "opus". HDR has to be named, with a frame rate, and
            // is refused where the screen can't show it.
            let transfer = video.codec.split(separator: ".").dropFirst(6).first.flatMap { Int($0) }
            let range = transfer == 16 ? ",VIDEO-RANGE=PQ" : transfer == 18 ? ",VIDEO-RANGE=HLG" : ""
            let rate = video.frameRate > 0 ? ",FRAME-RATE=" + String(format: "%.3f", video.frameRate) : ""
            // Without CLOSED-CAPTIONS=NONE, AVPlayer lists an empty caption track.
            let start = begin > 0 ? "\n#EXT-X-START:TIME-OFFSET=\(String(format: "%.3f", begin)),PRECISE=YES" : ""
            reply(.init(type: playlist, data: Data("""
            #EXTM3U
            #EXT-X-VERSION:7
            #EXT-X-INDEPENDENT-SEGMENTS\(start)
            #EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Default",DEFAULT=YES,AUTOSELECT=YES,URI="a.m3u8"
            #EXT-X-STREAM-INF:BANDWIDTH=45000000,CODECS="\(video.codec),\(audio.head.mp4 == nil ? "Opus" : audio.codec)",RESOLUTION=\(head.width)x\(head.height)\(rate)\(range),AUDIO="a",CLOSED-CAPTIONS=NONE
            v.m3u8

            """.utf8)))
        case "v.m3u8": reply(.init(type: playlist, data: list(video, "v")))
        case "a.m3u8": reply(.init(type: playlist, data: list(audio, "a")))
        case "v-init.mp4", "a-init.mp4":
            reply((try? Data(contentsOf: file(name.hasPrefix("v"), nil))).map { .init(type: "video/mp4", data: $0) })
        default:
            let isVideo = name.hasPrefix("v")
            let track = isVideo ? video : audio
            guard name.hasSuffix(".m4s"), let index = Int(name.dropFirst().dropLast(4)),
                  index >= 0, index < track.head.cues.count else { return reply(nil) }
            if isVideo { lastAsked = track.start(index) }
            waiters.append(Waiter(isVideo: isVideo, index: index, since: Date(), reply: reply))
            answerWaiters()
        }
    }

    private func list(_ track: Track, _ prefix: String) -> Data {
        let lengths = (0..<track.head.cues.count).map { Double(track.end($0) - track.start($0)) / 1_000 }
        var text = "#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:\(Int((lengths.max() ?? 1).rounded(.up)))\n" +
            "#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI=\"\(prefix)-init.mp4\"\n"
        for (index, length) in lengths.enumerated() {
            text += "#EXTINF:\(String(format: "%.3f", length)),\n\(prefix)\(index).m4s\n"
        }
        return Data((text + "#EXT-X-ENDLIST\n").utf8)
    }

    private func answerWaiters() {
        let now = Date()
        waiters.removeAll { waiter in
            guard let track = waiter.isVideo ? video : audio else { return false }
            if track.ready[waiter.index] != nil {
                let data = try? Data(contentsOf: file(waiter.isVideo, waiter.index))
                waiter.reply(data.map { .init(type: "video/mp4", data: $0) })
                return true
            }
            guard now.timeIntervalSince(waiter.since) > 25 else { return false }
            waiter.reply(nil)
            return true
        }
    }

    private func file(_ isVideo: Bool, _ index: Int?) -> URL {
        folder.appendingPathComponent("\(isVideo ? "v" : "a")\(index.map(String.init) ?? "-init")")
    }

    // MARK: What to fetch next

    struct State {
        var hasHeads = false
        var size = ""
        /// Milliseconds: the first gap within the asked range, and how far it is filled from its start.
        var missing: Int?
        var filled = 0
        /// Filled up to the end of the video.
        var reachesEnd = false
        var waiting = 0
        /// On disk, and everything the page sent.
        var bytes = 0
        var received = 0
    }

    /// Looks from `position`, or from AVPlayer's last request.
    func state(from position: Int?, ahead: Int) -> State {
        lock.lock()
        defer { lock.unlock() }
        answerWaiters()
        var state = State()
        state.waiting = waiters.count
        state.bytes = bytes
        state.received = received
        guard let video, let audio else { return state }
        let head = video.head
        state.hasHeads = true
        state.size = "\(head.width)x\(head.height)"
        let from = position ?? lastAsked
        var gap: Int?
        for track in [video, audio] {
            var index = track.index(at: from)
            let count = track.head.cues.count
            while index < count, track.ready[index] != nil { index += 1 }
            if index < count { gap = min(gap ?? .max, track.start(index)) }
        }
        state.reachesEnd = gap == nil
        state.filled = max(0, (gap ?? head.duration) - from)
        if let gap, gap < from + ahead { state.missing = gap }
        return state
    }
}
