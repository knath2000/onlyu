// Queue rules harness: the app's real QueueStore, QueueCoordinator and bridge decoding, on the Mac.
// Run: scripts/tests/queue/run.sh
import Foundation

@MainActor final class FakeHost: QueuePlaybackHost {
    var plays: [(id: String, style: QueuePlayStyle)] = []
    var refused: Set<String> = []
    var probes: [String: QueueProbe] = [:]
    var ids: [String] { plays.map(\.id) }
    func playQueueVideo(id: String, style: QueuePlayStyle) -> Bool {
        plays.append((id, style))
        return !refused.contains(id)
    }
    func probeQueueVideo(id: String) async -> QueueProbe { probes[id] ?? .loading }
}

@MainActor final class Rig {
    let url: URL
    let store: QueueStore
    let host = FakeHost()
    let queue: QueueCoordinator
    init(url: URL? = nil) {
        self.url = url ?? FileManager.default.temporaryDirectory
            .appendingPathComponent("onlyu-queue-\(UUID().uuidString)/queue.json")
        store = QueueStore(fileURL: self.url)
        queue = QueueCoordinator(store: store, checkInterval: .milliseconds(20)) { _, _ in }
        queue.host = host
    }
    func add(_ id: String, _ action: String = "addLast") {
        guard case let .queue(command) = BridgeMessage(type: "queue", dictionary: ["action": action, "video": ["videoId": id]]) else { return }
        queue.add(command)
    }
    func event(_ name: String, _ id: String?, title: String? = nil, time: Double = 1) {
        var body: [String: Any] = ["event": name, "currentTime": time]
        if let id { body["videoId"] = id }
        if let title { body["title"] = title }
        queue.handle(PlayerEvent(dictionary: body))
    }
    /// A video the user opened, now playing.
    func open(_ id: String) { queue.userOpened(QueueVideo(videoId: id)); event("playing", id) }
    func finish(_ id: String) { event("ended", id) }
    var order: String { store.items.map { String($0.videoId.last!) }.joined() }
    var current: String { store.currentItem?.videoId ?? "-" }
}

var failures = 0
@MainActor func check(_ ok: Bool, _ name: String, _ detail: @autoclosure () -> String = "") {
    if !ok { failures += 1; print("FAIL \(name) \(detail())") }
}
func pause(_ ms: Int) async { try? await Task.sleep(for: .milliseconds(ms)) }
let A = "video000A", B = "video000B", C = "video000C", D = "video000D", E = "video000E", X = "video000X", Y = "video000Y"

@MainActor func run() async {
    do { // Q1: adding while something is loaded never interrupts it, whichever view the menu was in.
        let r = Rig(); r.open(A); r.add(B); r.add(C)
        check(r.host.plays.isEmpty, "add does not interrupt")
        check(r.order == "ABC" && r.current == A, "playing video seeds the queue", r.order)
        r.finish(A)
        check(r.host.ids == [B] && r.host.plays[0].style == .keepCurrentView, "advance keeps the view")
        r.event("playing", B); r.finish(B); r.event("playing", C); r.finish(C)
        check(r.host.ids == [B, C] && !r.store.isActive, "queue finishes and clears")
    }
    do { // Added while the opened video is still loading; nothing loaded; after closing.
        let r = Rig(); r.queue.userOpened(QueueVideo(videoId: A)); r.add(B)
        check(r.host.plays.isEmpty && r.order == "AB", "add while loading")
        let s = Rig(); s.add(A)
        check(s.host.ids == [A] && s.host.plays[0].style == .fullscreen, "empty queue starts")
        let t = Rig(); t.open(A); t.queue.watchClosed(); t.add(B)
        check(t.host.ids == [B], "closed video does not count as playing")
    }
    do { // Q2: shuffle plays everything once; with repeat, every round does.
        for _ in 0..<300 {
            let r = Rig(); r.open(A); for v in [B, C, D, E] { r.add(v) }
            r.store.shuffleEnabled = true
            var seen = [A], now = A
            while true { r.finish(now); guard r.store.isActive else { break }; now = r.current; seen.append(now); r.event("playing", now) }
            check(seen.count == 5 && Set(seen).count == 5, "shuffle plays each once", "\(seen)")
            if failures > 0 { break }
        }
        let r = Rig(); r.open(A); for v in [B, C] { r.add(v) }
        r.store.shuffleEnabled = true; r.store.repeatEnabled = true
        var seen = [A], now = A
        for _ in 0..<8 { r.finish(now); now = r.current; seen.append(now); r.event("playing", now) }
        for start in [0, 3, 6] { check(Set(seen[start..<start + 3]).count == 3, "repeat+shuffle round", "\(seen)") }
        check(zip(seen, seen.dropFirst()).allSatisfy { $0 != $1 }, "no immediate repeat", "\(seen)")
    }
    do { // Q3: detours join the queue and it carries on.
        let r = Rig(); r.open(A); r.add(B); r.open(X)
        check(r.order == "AXB" && r.current == X, "detour becomes current", r.order)
        r.open(Y)
        r.finish(Y)
        check(r.host.ids == [B], "queue continues after a detour")
        let q = Rig(); q.open(A); q.add(B); q.event("playing", X); q.finish(X)
        check(q.host.ids == [B], "detour opened inside the watch page")
        let saved = Rig(url: r.url)
        check(saved.current == B, "restored current")
        saved.open(X); saved.finish(X)
        check(saved.host.ids == [B], "restored item still plays after a detour", saved.order)
        let quick = Rig(); quick.open(A); quick.add(B)
        quick.queue.userOpened(QueueVideo(videoId: X)); quick.open(Y); quick.finish(Y)
        check(quick.host.ids == [B], "abandoned detour is not played later", quick.order)
    }
    do { // Tapping a different video while the next one loads.
        let r = Rig(); r.open(A); r.add(B); r.finish(A); r.queue.userOpened(QueueVideo(videoId: X))
        r.event("playing", B)
        check(r.current == X, "late target does not take over")
        r.event("playing", X); r.finish(X)
        check(r.host.ids == [B, B], "interrupted item still gets its turn", r.order)
    }
    do { // Q10: late events from the old video.
        let r = Rig(); r.open(A); r.add(B); r.add(C); r.finish(A)
        r.event("videoChanged", A); r.event("playing", A); r.finish(A); r.finish(B)
        check(r.current == B && r.host.ids == [B], "old events ignored while advancing", "\(r.host.ids)")
        r.event("playing", B); r.finish(A)
        check(r.current == B && r.host.ids == [B], "late ended ignored after advancing")
    }
    do { // Q9: failures.
        let r = Rig(); r.open(A); r.add(B); r.add(C); r.host.probes[B] = .failed; r.finish(A); await pause(60)
        check(r.host.ids == [B, C], "unavailable video skipped", "\(r.host.ids)")
        let slow = Rig(); slow.open(A); slow.add(B); slow.add(C); slow.finish(A); await pause(45)
        check(slow.host.ids == [B], "slow video gets time"); await pause(80)
        check(slow.host.ids.prefix(2) == [B, C], "video that never loads is skipped", "\(slow.host.ids)")
        let paused = Rig(); paused.open(A); paused.add(B); paused.add(C); paused.host.probes[B] = .ready; paused.finish(A); await pause(120)
        check(paused.host.ids == [B] && paused.current == B, "loaded but paused is not skipped")
        let offline = Rig(); offline.open(A); offline.add(B); offline.add(C); offline.host.probes[B] = .offline; offline.finish(A); await pause(150)
        check(offline.host.ids == [B], "offline waits")
        offline.queue.clear()
        let refused = Rig(); refused.open(A); refused.add(B); refused.add(C); refused.host.refused = [B]; refused.finish(A)
        check(refused.host.ids == [B, C], "refused video skipped")
        let loop = Rig(); loop.open(A); loop.add(B); loop.store.repeatEnabled = true
        loop.host.probes = [A: .failed, B: .failed]; loop.finish(A); await pause(300)
        check(loop.host.plays.count == 2 && loop.store.isActive, "one pass, then stop", "\(loop.host.ids)")
        let auto = Rig(); auto.open(A); auto.add(B); auto.finish(A); auto.event("playing", X); await pause(120)
        check(auto.current == X && auto.order == "AXB", "another video won: keep it, keep the queue", auto.order)
    }
    do { // Repeat one, select, replay.
        let r = Rig(); r.add(A); r.event("playing", A); r.store.repeatEnabled = true; r.finish(A)
        check(r.host.ids == [A, A], "repeat one replays")
        r.event("playing", A); r.queue.select(r.store.items[0])
        check(r.host.plays.count == 2, "tapping the playing row does nothing")
        r.queue.play(r.store.items[0])
        check(r.host.plays.count == 3, "Replay restarts")
        r.queue.watchClosed(); r.queue.select(r.store.items[0])
        check(r.host.plays.count == 4, "tapping the current row plays it when closed")
    }
    do { // Q7: drag, both ways, and never above the current row.
        let r = Rig(); r.open(A); for v in [B, C, D] { r.add(v) }
        func id(_ v: String) -> UUID { r.store.items.first { $0.videoId == v }!.id }
        r.store.move(itemID: id(B), onto: id(C)); check(r.order == "ACBD", "down one", r.order)
        r.store.move(itemID: id(C), onto: id(D)); check(r.order == "ABDC", "to the end", r.order)
        r.store.move(itemID: id(C), onto: id(B)); check(r.order == "ACBD", "up", r.order)
        r.store.move(itemID: id(D), onto: id(A)); check(r.order == "ADCB", "not above current", r.order)
        r.store.move(itemID: id(A), onto: id(B)); check(r.order == "ADCB", "current stays", r.order)
    }
    do { // Placement, moving instead of duplicating, metadata.
        let r = Rig(); r.open(A); r.add(B); r.add(C, "addNext"); check(r.order == "ACB", "next", r.order)
        r.add(B, "addNext"); check(r.order == "ABC", "moved, not duplicated", r.order)
        r.add(A); check(r.order == "ABC", "current is not duplicated", r.order)
        r.event("videoChanged", A, title: "Real title")
        check(r.store.currentItem?.title == "Real title", "metadata refreshes")
    }
    do { // Lock screen next.
        let r = Rig(); check(!r.queue.next(), "next without a queue")
        r.open(A); r.add(B); r.add(C)
        check(r.queue.next() && r.host.ids == [B] && r.host.plays[0].style == .keepCurrentView, "next keeps the view")
        check(r.queue.next() && r.current == C, "a second press while loading moves on", r.current)
        r.event("playing", B)
        check(r.current == C, "the skipped video reporting late is ignored", r.order)
        r.event("playing", C)
        check(!r.queue.next() && r.store.isActive, "nothing after the last item; queue kept")
        r.store.repeatEnabled = true
        check(r.queue.next() && r.current == A, "repeat wraps")
    }
    do { // Next abandons a detour that never played.
        let r = Rig(); r.open(A); r.add(B); r.queue.userOpened(QueueVideo(videoId: X))
        check(r.queue.next() && r.order == "AB" && r.current == B, "detour dropped", r.order)
    }
    do { // Lock screen previous.
        let r = Rig(); check(!r.queue.previous(position: 0), "previous without a queue")
        r.open(A); r.add(B)
        check(!r.queue.previous(position: 0), "first item restarts")
        r.finish(A); r.event("playing", B)
        check(!r.queue.previous(position: 3.5) && r.current == B, "past 3 s restarts")
        check(r.queue.previous(position: 3) && r.current == A, "early goes back", r.current)
        check(r.host.plays.last?.style == .keepCurrentView, "previous keeps the view")
        r.event("playing", A)
        check(r.queue.next() && r.current == B && r.order == "AB", "forward again", r.order)
        check(r.queue.previous(position: 200) && r.current == A, "position is stale while loading")
    }
    do { // Native player: whether an ended video would move the queue on.
        let r = Rig(); r.open(A)
        check(!r.queue.willAdvance(after: A), "no queue, no advance")
        r.add(B)
        check(r.queue.willAdvance(after: A), "a following item advances")
        check(!r.queue.willAdvance(after: X), "another video does not")
        r.finish(A)
        check(!r.queue.willAdvance(after: B), "not while the next one loads")
        r.event("playing", B)
        check(!r.queue.willAdvance(after: B), "last item")
        r.store.repeatEnabled = true
        check(r.queue.willAdvance(after: B), "repeat goes round")
    }
    do { // Native player: when it starts by itself.
        var p = NativeStartPolicy()
        check(!p.claim(A, enabled: false), "setting off")
        check(p.claim(A, enabled: true), "first open asks")
        check(!p.claim(A, enabled: true), "one request per video")
        check(p.claim(B, enabled: true), "the next video asks")
        p.opened()
        check(p.claim(B, enabled: true), "a new open asks again")
        check(p.swapsInPlace(nativeActive: true, keepsView: true, enabled: true), "next video swaps")
        check(!p.swapsInPlace(nativeActive: true, keepsView: false, enabled: true), "a tapped video does not")
        check(!p.swapsInPlace(nativeActive: false, keepsView: true, enabled: true), "web stays web")
        // A refusal, or choosing the web player, only concerns that video.
        check(!p.claim(B, enabled: true), "the refused video is not asked for again by itself")
        check(p.claim(X, enabled: true), "a refusal doesn't stop the next video")
        check(p.swapsInPlace(nativeActive: true, keepsView: true, enabled: true), "nor swapping")
        check(!p.swapsInPlace(nativeActive: true, keepsView: true, enabled: false), "the setting does")
    }
    do { // Native player: where a video begins, without waiting for the page unless it has to.
        let plain = NativeStartPosition()
        check(plain.pageWait == 0, "an unwatched video doesn't wait for the page")
        check(plain.begin(page: nil) == 0, "and begins at 0")
        check(plain.begin(page: 40) == 40, "the page's position is used if it is there")
        let linked = NativeStartPosition(link: 90, hasProgress: true)
        check(linked.pageWait == 0 && linked.begin(page: 40) == 90, "the link's time comes first")
        let watched = NativeStartPosition(hasProgress: true)
        check(watched.pageWait == 1.5, "a partly watched video waits for its position")
        // The page answers after the video has begun.
        check(plain.correction(page: 1633, at: 2, hasSought: false) == 1633, "a late position is taken over")
        check(plain.correction(page: 1633, at: 6, hasSought: false) == nil, "but not once it has been watched")
        check(watched.correction(page: 1633, at: 6, hasSought: false) == 1633, "longer when progress was shown")
        check(plain.correction(page: 1633, at: 2, hasSought: true) == nil, "never after a seek")
        check(plain.correction(page: 3, at: 1, hasSought: false) == nil, "no jump over a few seconds")
        check(plain.correction(page: nil, at: 1, hasSought: false) == nil, "no position, no jump")
        check(linked.correction(page: 1633, at: 91, hasSought: false) == nil, "the link stays")
    }
    do { // Native player: how long a start may take.
        check(NativeStartLimit.answer == 14, "below the queue's 15 s skip")
        check(NativeStartLimit.stream(isNext: false) == 6, "an opened video's stream")
        check(!NativeStartLimit.wantsSecondTry(after: 2.4, tries: 1) && NativeStartLimit.wantsSecondTry(after: 2.5, tries: 1), "a late stream is opened again")
        check(!NativeStartLimit.wantsSecondTry(after: 5, tries: 2), "once")
        check(NativeStartLimit.stream(isNext: true) == 14, "a next video may be off screen, where web can't take over")
        check(NativeStartLimit.pageData == 8, "the page's data, from when it is asked for")
    }
    do { // Native player: when the page's data stands in for YouTube's stream.
        func wants(_ after: TimeInterval, lost: Bool = false, away: Bool = false, able: Bool = true) -> Bool {
            NativeStandIn.isWanted(after: after, streamIsLost: lost, isAway: away, isSupported: able)
        }
        check(!wants(2.4) && wants(2.5), "a slow stream gets company")
        check(wants(0, lost: true), "a refused one is replaced at once")
        check(!wants(9, lost: true, away: true), "off screen the page may sleep")
        check(!wants(9, lost: true, able: false), "not before iOS 26.2")
        check(NativeStandIn.height(isGenerous: true) == 1080 && NativeStandIn.height(isGenerous: false) == 720, "smaller where data is dear")
        // Back to YouTube's stream.
        var back = NativeStandIn.Return(since: Date(timeIntervalSince1970: 0))
        func at(_ s: TimeInterval) -> Date { Date(timeIntervalSince1970: s) }
        check(!back.isDue(at: at(7), filled: 30) && back.isDue(at: at(8), filled: 30), "not in the first seconds")
        check(!back.isDue(at: at(8), filled: 5), "not with little left to play under it")
        back.failed(at: at(20))
        check(!back.isDue(at: at(49), filled: 30) && back.isDue(at: at(50), filled: 30), "again after 30 s")
        back.failed(at: at(60))
        check(!back.isDue(at: at(119), filled: 30) && back.isDue(at: at(120), filled: 30), "then once a minute")
    }
    do { // Blocked while the phone is locked.
        let r = Rig(); r.open(A); for id in [B, C, D, E] { r.add(id) }
        r.finish(A)
        check(r.queue.blocked(B) && r.host.ids == [B, C], "a blocked video is passed over", "\(r.host.ids)")
        check(r.store.items.map(\.videoId) == [A, B, C, D, E], "and stays in the queue", r.order)
        check(r.queue.blocked(C) && r.current == D, "twice")
        check(!r.queue.blocked(D) && r.host.ids == [B, C, D] && r.current == D, "the third in a row stops it", "\(r.host.ids)")
        let mixed = Rig(); mixed.open(A); for id in [B, C, D, E] { mixed.add(id) }
        mixed.finish(A); _ = mixed.queue.blocked(B); _ = mixed.queue.blocked(C); mixed.event("playing", D)
        check(mixed.queue.blocked(D) && mixed.current == E, "one that plays starts the count again")
        let last = Rig(); last.open(A); last.add(B); last.finish(A)
        check(!last.queue.blocked(B) && last.current == B, "nothing after it")
        let none = Rig(); none.open(A)
        check(!none.queue.blocked(A), "no queue")
        check(!r.queue.blocked(X), "another video")
    }
    do { // Native request log: what counts as a bot block.
        func kind(_ http: Int, _ status: String, _ reason: String = "-") -> NativeRequestLog.Outcome {
            NativeRequestLog.classify(http: http, status: status, reason: reason)
        }
        check(kind(200, "OK") == .ok, "ok")
        check(kind(200, "LOGIN_REQUIRED", "Sign in to confirm you\u{2019}re not a bot") == .bot, "bot")
        check(kind(200, "LOGIN_REQUIRED", "Sign in to confirm your age") == .other, "age is not a bot block")
        check(kind(200, "LOGIN_REQUIRED", "This video is private") == .other, "sign-in refusal")
        check(kind(200, "UNPLAYABLE", "bot") == .other, "only LOGIN_REQUIRED")
        check(kind(403, "?") == .http403 && kind(429, "?") == .http429 && kind(500, "?") == .other, "http codes")
    }
    do { // Native request log: address tags.
        let a = NativeRequestLog.address("2001:db8:1:2:aaaa:bbbb:cccc:dddd")
        let sameNetwork = NativeRequestLog.address("2001:db8:1:2::1%en0")
        let other = NativeRequestLog.address("2001:db8:9:9::1")
        check(a.ip == "v6" && a.tag?.count == 9, "v6 tag", a.tag ?? "-")
        check(a.tag?.prefix(4) == sameNetwork.tag?.prefix(4) && a.tag != sameNetwork.tag, "same /64, other address")
        check(a.tag?.prefix(4) != other.tag?.prefix(4), "other network")
        for v4 in ["192.168.1.20", "::ffff:192.168.1.20"] {
            let answer = NativeRequestLog.address(v4)
            check(answer.ip == "v4" && answer.tag == nil, "v4 has no tag", v4)
        }
        check(NativeRequestLog.address(nil).ip == "unknown" && NativeRequestLog.address("junk").ip == "unknown", "no address")
    }
    do { // Native request log: cap, reload, counts and nothing private.
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("onlyu-requests-\(UUID().uuidString)/requests.json")
        let now = Date()
        let address = "2001:db8:1:2:aaaa:bbbb:cccc:dddd"
        let tag = NativeRequestLog.address(address).tag
        func entry(_ ago: TimeInterval, _ result: NativeRequestLog.Outcome, _ network: String = "wifi") -> NativeRequestLog.Entry {
            NativeRequestLog.Entry(date: now.addingTimeInterval(-ago), trigger: .auto, network: network, ip: "v6",
                                   tag: tag, proto: "h2", vpn: false, proxy: false, reused: false,
                                   result: result, http: 200, status: "OK", duration: 0.4)
        }
        let log = NativeRequestLog(fileURL: url)
        check(log.entries.isEmpty && log.summary() == "No native requests recorded.", "empty")
        for _ in 0..<105 { log.add(entry(7200, .ok)) }
        check(log.entries.count == 100, "cap", "\(log.entries.count)")
        log.add(entry(1800, .bot))
        log.add(entry(60, .ok, "cellular"))
        check(log.count(within: 600, of: now) == 1 && log.count(within: 3600, of: now) == 2
              && log.count(within: 86400, of: now) == 100, "counts by age")
        let reloaded = NativeRequestLog(fileURL: url)
        check(reloaded.entries == log.entries, "reload from disk")
        let text = reloaded.summary(now: now)
        check(text.contains("wifi v6: 99 (ok=98 bot=1)") && text.contains("cellular v6: 1 (ok=1)"), "totals", text)
        check(text.contains("cellular: last ok ") && text.contains("last block -"), "last block", text)
        let saved = String(decoding: try! Data(contentsOf: url), as: UTF8.self)
        check(!text.contains("2001:") && !saved.contains("2001:") && !saved.contains("videoId"), "nothing private")
        try! Data("not json".utf8).write(to: url)
        let broken = NativeRequestLog(fileURL: url)
        check(broken.entries.isEmpty, "corrupt file starts empty")
        broken.add(entry(0, .ok))
        check(NativeRequestLog(fileURL: url).entries.count == 1, "and is written over")
    }
    do { // Watch history: stretches, seeks, speed, pauses, schedule.
        let t0 = Date(timeIntervalSince1970: 1_000_000)
        func at(_ s: Double) -> Date { t0.addingTimeInterval(s) }
        var h = WatchHistory(videoId: A)
        check(h.playbackId.count == 16 && h.playbackId != WatchHistory(videoId: A).playbackId, "random playback id")
        for s in 0...9 { h.sample(position: 100 + Double(s), rate: 1, playing: true, at: at(Double(s))) }
        check(h.pending == [.init(start: 100, end: 109, rate: 1)], "one stretch", "\(h.pending)")
        check(!h.isDue(at: at(9)) && h.isDue(at: at(10)), "first report at 10 s")
        let first = h.take(at: at(10))
        check(first?.elapsed == 10 && h.pending.isEmpty && h.take(at: at(10)) == nil, "taken once")
        h.sample(position: 110, rate: 1, playing: true, at: at(10))
        check(h.pending == [.init(start: 109, end: 110, rate: 1)], "carries on after a report")
        h.putBack(first!.stretches, at: at(10))
        check(h.pending.count == 2 && !h.isDue(at: at(12)) && h.isDue(at: at(13)), "refused: kept and offered soon")
        _ = h.take(at: at(13))

        h.sample(position: 300, rate: 1, playing: true, at: at(11))
        h.sample(position: 301, rate: 1, playing: true, at: at(12))
        h.sample(position: 50, rate: 1, playing: true, at: at(12.2))
        h.sample(position: 51, rate: 1, playing: true, at: at(13.2))
        check(h.pending == [.init(start: 300, end: 301, rate: 1), .init(start: 50, end: 51, rate: 1)],
              "seeks both ways aren't watched", "\(h.pending)")
        h.sample(position: 52, rate: 1, playing: false, at: at(14.2))
        h.sample(position: 52.5, rate: 1, playing: false, at: at(20))
        h.sample(position: 52.5, rate: 2, playing: true, at: at(21))
        h.sample(position: 62.5, rate: 2, playing: true, at: at(26))
        check(h.pending.dropFirst() == [.init(start: 50, end: 52, rate: 1), .init(start: 52.5, end: 62.5, rate: 2)],
              "paused, then double speed", "\(h.pending)")
        let script = h.script([.init(start: 0, end: 1.5, rate: 1)], elapsed: .nan, state: "paused", final: true)
        check(script == "{id:'\(h.playbackId)',state:'paused',final:true,elapsed:0.000,stretches:[[0.000,1.500,1.000]]}",
              "script", script)

        var long = WatchHistory(videoId: A)
        var sent: [Int] = []
        for s in 0...120 {
            long.sample(position: Double(s), rate: 1, playing: true, at: at(Double(s)))
            if long.isDue(at: at(Double(s))) { _ = long.take(at: at(Double(s))); sent.append(s) }
        }
        check(sent == [10, 20, 30, 70, 110], "YouTube's schedule", "\(sent)")
    }
    do { // 1440p/2160p gives way before it runs dry.
        let begin = Date(timeIntervalSince1970: 1_000_000)
        /// Second and reason of the first drop. `filled` is asked for each second.
        func run(_ seconds: Int, rate: Double = 1, sinceSeek: (Int) -> Double = { _ in 100 }, playing: Bool = true,
                 waiting: (Double) -> Bool = { $0 <= 0 }, reachesEnd: Bool = false,
                 _ filled: (Int) -> Double) -> (Int, String)? {
            var p = HighResFeedPolicy()
            for s in 0..<seconds {
                let left = max(0, filled(s))
                if let why = p.reasonToLeave(filled: left, reachesEnd: reachesEnd, rate: rate, isPlaying: playing,
                                             isWaiting: waiting(left), sinceSeek: sinceSeek(s),
                                             at: begin.addingTimeInterval(Double(s))) { return (s, why) }
            }
            return nil
        }
        let trickle = run(200) { 45 - Double($0) * 0.5 }
        check(trickle?.1 == "running low" && 45 - Double(trickle!.0) * 0.5 > 11, "a trickle leaves with time to spare", "\(String(describing: trickle))")
        let stop = run(100) { 45 - Double($0) }
        check(stop?.1 == "running low" && stop!.0 < 36, "a full stop too", "\(String(describing: stop))")
        check(run(300) { 30 + Double($0 % 5) } == nil, "a steady supply stays")
        check(run(300) { 11 + Double(5 - $0 % 5) } == nil, "steady in segments, though low, stays")
        check(run(60) { min(90, 12 + Double($0)) } == nil, "filling up after the start stays")
        // Seen in the simulator: a healthy 2160p start.
        let start: [Double] = [15, 14, 13, 12, 11, 12, 13, 14, 13, 14, 13, 14, 16, 18, 20]
        check(run(60) { $0 < start.count ? start[$0] : 30 } == nil, "a dip after the start stays")
        check(run(300) { 45 - Double($0) * 0.2 }.map { $0.0 > 160 && 45 - Double($0.0) * 0.2 > 5.5 } == true, "a slow leak leaves at the floor")
        check(run(8, sinceSeek: { Double($0) }) { _ in 0 } == nil, "a seek gets time to load")
        check(run(30, sinceSeek: { Double($0) }) { _ in 0 }?.0 == 8, "but not for ever")
        check(run(60, reachesEnd: true) { 50 - Double($0) } == nil, "the end of the video is no shortage")
        check(run(60, playing: false) { _ in 1 } == nil, "paused stays")
        let fast = run(100, rate: 2) { 90 - 2 * Double($0) }
        check(fast.map { 90 - 2 * $0.0 >= 21 } == true, "double speed leaves earlier", "\(String(describing: fast))")
        check(run(30, waiting: { _ in true }) { _ in 10 }?.1 == "stalled", "a stall leaves")

        var p = HighResFeedPolicy()
        check(p.mayStart(at: begin) && p.enough == 12 && p.ceiling == nil, "a new video may start")
        p.dropped(from: 2160, offered: [2160, 1440], at: begin)
        check(!p.mayStart(at: begin.addingTimeInterval(29)) && p.mayStart(at: begin.addingTimeInterval(30)), "waits before the next try")
        check(p.ceiling == 1440 && p.enough == 25 && !p.isOver, "one step down, with more on disk")
        p.dropped(from: 1440, offered: [2160, 1440], at: begin)
        check(p.isOver && !p.mayStart(at: begin.addingTimeInterval(1_000)), "a second drop ends it")

        func slow(playing: Bool = true, _ filled: Double) -> Int? {
            var p = HighResFeedPolicy()
            p.started()
            return (0..<200).first { p.isTooSlow(filled: filled, reachesEnd: false, isPlaying: playing, at: begin.addingTimeInterval(Double($0))) }
        }
        check(slow(5) == 46 && slow(12) == nil && slow(playing: false, 5) == nil, "a slow load is given up", "\(String(describing: slow(5)))")
    }
    do { // The lock screen is told only what iOS can't work out.
        let begin = Date(timeIntervalSince1970: 1_000_000)
        func entry(_ elapsed: Double, rate: Double = 1, title: String = "T", id: String = A) -> NowPlayingEntry {
            .init(videoId: id, title: title, artist: "C", duration: 600, elapsed: elapsed, rate: rate, defaultRate: 1)
        }
        func due(_ next: NowPlayingEntry, after seconds: Double, from first: NowPlayingEntry? = nil) -> Bool {
            var w = NowPlayingWrites()
            w.wrote(first ?? entry(100), at: begin)
            return w.isDue(next, interval: 30, at: begin.addingTimeInterval(seconds))
        }
        check(NowPlayingWrites().isDue(entry(0), interval: 30, at: begin), "the first one is written")
        check(!due(entry(101), after: 1) && !due(entry(129), after: 29), "steady playback isn't")
        check(due(entry(130), after: 30), "written again after the interval")
        check(due(entry(160), after: 1) && due(entry(40), after: 1), "seeks both ways are")
        check(due(entry(101, rate: 0), after: 1) && due(entry(101, rate: 2), after: 1), "pause and speed are")
        check(!due(entry(100, rate: 0), after: 20, from: entry(100, rate: 0)), "staying paused isn't")
        check(!due(entry(140, rate: 2), after: 20, from: entry(100, rate: 2)), "double speed is followed")
        check(due(entry(101, title: "U"), after: 1) && due(entry(101, id: B), after: 1), "title and video are")
        check(due(entry(100), after: 5), "a stall is")
        check(due(entry(100), after: -5), "a clock set back is")
        var w = NowPlayingWrites()
        w.wrote(entry(100), at: begin)
        check(w.isDue(entry(100), interval: 0, at: begin), "without an interval always")
        w.forget()
        check(w.isDue(entry(100), interval: 30, at: begin), "after forgetting too")
    }
    do { // The stall log.
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("onlyu-stalls-\(UUID().uuidString)/s.json")
        func entry(_ kind: PlaybackStallLog.Kind, _ duration: Double, highRes: Bool = false) -> PlaybackStallLog.Entry {
            .init(date: Date(), kind: kind, isHighRes: highRes, picked: highRes ? 2160 : 0, height: 1080, speed: 1,
                  network: "wifi", lowData: false, isAway: false, reason: "min-stalls", ahead: 0.2,
                  disk: highRes ? 3 : nil, observed: 4_000_000, indicated: 5_500_000, duration: duration, gaveUp: false)
        }
        let log = PlaybackStallLog(fileURL: url)
        log.add(entry(.stall, 0.1)); log.add(entry(.start, 1)); log.add(entry(.seek, 1.9))
        check(log.entries.isEmpty, "short and normal waits aren't kept")
        log.add(entry(.stall, 4)); log.add(entry(.seek, 3)); log.add(entry(.stall, 6, highRes: true))
        let summary = PlaybackStallLog(fileURL: url).summary()
        check(summary.contains("hls (up to 1080p) wifi: stall=1 (4s) seek=1 (3s)")
              && summary.contains("page (1440p/2160p) wifi: stall=1 (6s)")
              && summary.contains("disk=3s observed=4.0 needed=5.5 Mbps"), "summary, reloaded", summary)
        for _ in 0..<120 { log.add(entry(.stall, 1)) }
        check(log.entries.count == PlaybackStallLog.capacity, "the log is bounded")
    }
    do { // Less picture where it isn't worth its power.
        let begin = Date(timeIntervalSince1970: 0)
        func after(_ seconds: Double) -> Date { begin.addingTimeInterval(seconds) }
        var p = PlaybackPowerPolicy()
        func at(_ seconds: Double, _ place: PlaybackPowerPolicy.Place, low: Bool = false, hot: Bool = false,
                picked: Bool = false) -> (Int?, PlaybackPowerPolicy.Block?) {
            _ = p.update(place: place, isLowPower: low, isHot: hot, isPicked: picked, at: after(seconds))
            return (p.height, p.block)
        }
        check(at(0, .shown) == (nil, nil), "nothing is limited on screen")
        check(at(10, .hidden) == (nil, nil) && at(39, .hidden) == (nil, nil), "a short lock stays sharp")
        check(at(40, .hidden) == (480, nil), "480p once locked for 30 s, and the stream on disk plays on")
        check(at(41, .shown) == (nil, nil), "unlocking lifts it at once")
        check(at(50, .hidden) == (nil, nil) && at(79, .hidden) == (nil, nil), "the next lock counts from its own start")
        check(at(100, .card) == (nil, nil) && at(114, .card) == (nil, nil), "a moment on the card changes nothing")
        check(at(115, .card) == (720, .card), "the card steps down after 15 s")
        check(at(116, .shown) == (nil, nil), "expanding lifts it")
        check(at(120, .pip) == (nil, nil) && at(135, .pip) == (nil, .pip), "Picture in Picture gives up 1440p/2160p only")
        check(at(140, .shown, low: true) == (nil, .lowPower), "Low Power Mode")
        check(at(141, .shown, low: true, picked: true) == (nil, nil), "a hand pick outranks Low Power Mode")
        check(at(142, .shown, hot: true) == (nil, .heat), "heat")
        check(at(143, .shown, hot: true, picked: true) == (nil, nil), "a hand pick outranks heat")
        check(at(144, .shown) == (nil, .heat) && at(202, .shown) == (nil, .heat), "heat lasts until it has been cooler for 60 s")
        check(at(203, .shown) == (nil, nil), "cool again")
        check(at(210, .card, picked: true) == (nil, nil) && at(225, .card, picked: true) == (720, .card),
              "a hand pick doesn't keep 2160p on the card")
        check(p.update(place: .card, isLowPower: false, isHot: false, isPicked: true, at: after(226)) == false,
              "no news when nothing changed")
    }
    do { // What was loaded under a limit is loaded again.
        var s = SoftStretch(from: 160)
        check(s.step(at: 100) == .wait, "sharp picture is still loaded ahead")
        s.lifted(loadedTo: 200)
        check(s.step(at: 149) == .wait && s.step(at: 150) == .refresh, "in time for the soft part")
        check(s.step(at: 194) == .refresh && s.step(at: 196) == .forget, "a few seconds aren't worth it")
        s.limited()
        check(s.step(at: 199) == .refresh, "limited again")
        s.seeked(to: 20); s.lifted(loadedTo: 80)
        check(s.step(at: 5) == .wait && s.step(at: 20) == .refresh, "a seek under the limit loads softly from there")
        var short = SoftStretch(from: 100)
        short.lifted(loadedTo: 102)
        check(short.step(at: 90) == .forget, "a lock too short to matter")
    }
    do { // What the controls offer, by who draws the picture.
        let ours = PlayerFeatures()
        check(ours.canSeek && ours.hasSpeed && ours.hasAirPlay && ours.hasVoiceBoost && ours.hasAudioTracks && ours.canFill,
              "AVPlayer has everything")
        let page = PlayerFeatures(isPagePicture: true)
        check(page.canSeek && page.hasSpeed && page.canLoop, "a video on the page can be moved around in")
        check(!page.hasAirPlay && !page.hasVoiceBoost && !page.hasAudioTracks && !page.canFill, "what only AVPlayer can do")
        let live = PlayerFeatures(isLive: true, isPagePicture: true)
        check(!live.canSeek && !live.hasSpeed && !live.canLoop, "a live video only plays and pauses")
        check(!page.onlyChevron && PlayerFeatures(isPagePicture: true, needsPage: true).onlyChevron,
              "YouTube's own buttons are left free")
    }
    do { // The page's video ended: the queue first, then the autoplay setting.
        check(VideoEnd.after(queueAdvances: true, autoplay: true) == .queue, "the queue goes first")
        check(VideoEnd.after(queueAdvances: true, autoplay: false) == .queue, "also with autoplay off")
        check(VideoEnd.after(queueAdvances: false, autoplay: true) == .upNext, "then autoplay")
        check(VideoEnd.after(queueAdvances: false, autoplay: false) == .stay, "otherwise it stays")
    }
    do { // Input validation and lossy load.
        let r = Rig(); r.add("bad id!"); r.add(A, "explode")
        check(!r.store.isActive && r.host.plays.isEmpty, "bad id and unknown action rejected")
        r.open(A); r.add(B); r.add(C)
        var json = try! JSONSerialization.jsonObject(with: Data(contentsOf: r.url)) as! [String: Any]
        var items = json["items"] as! [[String: Any]]
        items[1].removeValue(forKey: "title"); json["items"] = items
        try! JSONSerialization.data(withJSONObject: json).write(to: r.url)
        check(Rig(url: r.url).order == "AC", "one bad entry is dropped alone", Rig(url: r.url).order)
    }
}

await run()
if failures > 0 { exit(1) }
print("queue rules harness: all checks passed")
