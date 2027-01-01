import Foundation

enum QueuePlayStyle: Equatable {
    /// The user picked this video: show it full screen.
    case fullscreen
    /// Auto-advance: stay in the miniplayer, Picture in Picture or background.
    case keepCurrentView
}

/// What the watch page says about a video the queue asked it to play.
enum QueueProbe: String {
    case loading, ready, playing, failed, offline
}

@MainActor
protocol QueuePlaybackHost: AnyObject {
    /// Returns false if the video cannot be requested at all.
    func playQueueVideo(id: String, style: QueuePlayStyle) -> Bool
    func probeQueueVideo(id: String) async -> QueueProbe
}

/// Every rule about what the queue does next. Spec: docs/ARCHITECTURE.md §7.
///
/// It knows nothing about WebKit, so `scripts/tests/queue` runs it on the Mac.
@MainActor
final class QueueCoordinator {
    /// A video that was requested but is not playing yet.
    private struct Transition {
        let id = UUID()
        let videoId: String
        /// Videos the page may still report late: what was playing, and any abandoned target.
        let stale: Set<String>
        let startedAt = Date()
        let requestedByQueue: Bool
        /// Another video that started instead, e.g. YouTube's own autoplay.
        var intruder: QueueVideo?
    }

    /// Checks without a sign of life before a video is skipped (15 s in the app).
    private static let checksBeforeSkipping = 3
    /// How long late events are ignored after the user opens a video.
    private static let userOpenSettleTime: TimeInterval = 10
    /// Past this point "previous" restarts the video.
    private static let restartAfter: Double = 3

    let store: QueueStore
    weak var host: QueuePlaybackHost?

    private let checkInterval: Duration
    private let log: (_ level: String, _ message: String) -> Void

    /// The video in the watch view, playing or loading. Nil when it is closed.
    private var loaded: QueueVideo?
    private var transition: Transition?
    private var checkTask: Task<Void, Never>?
    /// False while the current item still has its turn coming.
    private var currentHasPlayed = false
    /// The current item, if the user opened it from outside the queue and it hasn't played yet.
    private var pendingDetour: UUID?
    /// Items skipped in a row, so a queue of broken videos stops after one pass.
    private var failures = 0
    /// Videos YouTube blocked in a row while the phone was locked.
    private var blockedInARow = 0
    private static let blockedLimit = 3

    init(store: QueueStore,
         checkInterval: Duration = .seconds(5),
         log: @escaping (_ level: String, _ message: String) -> Void) {
        self.store = store
        self.checkInterval = checkInterval
        self.log = log
    }

    // MARK: User actions

    func add(_ command: QueueCommand) {
        let video = QueueVideo(command.video)
        let result = store.add(video, placement: command.action == .addNext ? .next : .last, nowPlaying: loaded)
        log("info", "\(command.action.rawValue) \"\(result.item.title)\" → \(store.positionText)")
        if result.seededNowPlaying { currentHasPlayed = true }
        if result.startPlayback { play(result.item) }
    }

    /// A row was tapped. The row that is already playing has nothing to do.
    func select(_ item: QueueItem) {
        if item.id == store.currentItemID, loaded?.videoId == item.videoId { return }
        play(item)
    }

    /// Plays an item from the start, even if it is the one playing now.
    func play(_ item: QueueItem) {
        failures = 0
        if item.id != store.currentItemID { discardPendingDetour() }
        pendingDetour = nil
        if store.shuffleEnabled, isUpcoming(item) {
            store.bringToCurrent(item.id, beforeCurrent: !currentHasPlayed)
        } else {
            store.makeCurrent(item.id)
        }
        start(item, style: .fullscreen)
    }

    func clear() {
        store.clear()
        pendingDetour = nil
        if transition?.requestedByQueue == true { endTransition() }
    }

    /// Lock screen "next". False when the queue has nothing to move to.
    func next() -> Bool {
        guard store.isActive else { return false }
        failures = 0
        // The current item is still owed its turn, e.g. YouTube's own video started instead.
        if transition == nil, !currentHasPlayed, let current = store.currentItem,
           current.videoId != loaded?.videoId {
            start(current, style: .keepCurrentView)
            return true
        }
        let abandoned = pendingDetour
        guard let item = store.advance() else { return false }
        pendingDetour = nil
        if let abandoned, abandoned != item.id { store.remove(itemID: abandoned) }
        log("info", "next → \"\(item.title)\" (\(store.positionText))")
        start(item, style: .keepCurrentView)
        return true
    }

    /// Lock screen "previous". False when the current video should restart instead: it is
    /// more than 3 s in, or nothing comes before it.
    func previous(position: Double) -> Bool {
        // While a video loads, the position still belongs to the one before.
        guard transition != nil || position <= Self.restartAfter,
              let index = store.currentIndex, index > 0 else { return false }
        let item = store.items[index - 1]
        failures = 0
        discardPendingDetour()
        store.makeCurrent(item.id)
        log("info", "previous → \"\(item.title)\" (\(store.positionText))")
        start(item, style: .keepCurrentView)
        return true
    }

    /// The user opened a video outside the queue panel.
    func userOpened(_ video: QueueVideo) {
        var stale = transition?.stale ?? []
        if let id = transition?.videoId { stale.insert(id) }
        if let id = loaded?.videoId { stale.insert(id) }
        stale.remove(video.videoId)
        endTransition()
        failures = 0
        loaded = video
        transition = Transition(videoId: video.videoId, stale: stale, requestedByQueue: false)
        takeDetour(video, played: false)
    }

    /// The watch view was closed.
    func watchClosed() {
        endTransition()
        loaded = nil
        discardPendingDetour()
    }

    /// Whether `ended` for this video would start another one.
    func willAdvance(after videoId: String) -> Bool {
        transition == nil && store.currentItem?.videoId == videoId && store.hasNext
    }

    /// YouTube blocked this video while the app was off screen, where nothing else can play it. Moves on
    /// and keeps it in the queue. False if it stays: nothing follows, or too many in a row.
    func blocked(_ videoId: String) -> Bool {
        guard store.currentItem?.videoId == videoId, store.hasNext else { return false }
        blockedInARow += 1
        guard blockedInARow < Self.blockedLimit else {
            log("warn", "\(blockedInARow) videos blocked in a row; stopped")
            blockedInARow = 0
            return false
        }
        log("warn", "passed over \"\(store.currentItem?.title ?? "-")\": blocked")
        endTransition()
        advance(afterFailure: true)
        return true
    }

    // MARK: Player events

    func handle(_ event: PlayerEvent) {
        guard let id = event.videoId ?? loaded?.videoId, id.isYouTubeVideoID else { return }
        let video = QueueVideo(videoId: id, title: event.title, channel: event.channel, duration: event.duration)
        switch event.event {
        case "playing": playing(video)
        case "videoChanged": changed(video)
        case "ended": ended(id)
        default: break
        }
    }

    private func playing(_ video: QueueVideo) {
        blockedInARow = 0
        if let current = transition {
            if video.videoId == current.videoId {
                endTransition()
                failures = 0
            } else if current.requestedByQueue {
                if !current.stale.contains(video.videoId) { transition?.intruder = video }
                return
            } else if isLate(video.videoId, in: current) {
                return
            } else {
                endTransition()
            }
        }
        loaded = video
        takeDetour(video, played: true)
        store.refresh(video)
    }

    private func changed(_ video: QueueVideo) {
        if let transition, video.videoId != transition.videoId {
            if transition.requestedByQueue || isLate(video.videoId, in: transition) { return }
        }
        loaded = video
        store.refresh(video)
    }

    private func isLate(_ id: String, in transition: Transition) -> Bool {
        transition.stale.contains(id) && Date().timeIntervalSince(transition.startedAt) < Self.userOpenSettleTime
    }

    private func ended(_ id: String) {
        // While something else is loading, only the previous video can end.
        guard transition == nil, id == store.currentItem?.videoId else { return }
        currentHasPlayed = true
        advance(afterFailure: false)
    }

    // MARK: Advancing

    private func advance(afterFailure: Bool) {
        if let next = store.advance() {
            log("info", "auto-advance → \"\(next.title)\" (\(store.positionText))")
            start(next, style: .keepCurrentView)
        } else if !afterFailure {
            // YouTube's own autoplay continues from here.
            log("info", "queue finished")
            clear()
        } else {
            log("warn", "last item did not play; queue kept")
        }
    }

    private func start(_ item: QueueItem, style: QueuePlayStyle) {
        // Quick repeated skips: every video passed over may still report late.
        var stale = transition?.stale ?? []
        if let id = loaded?.videoId { stale.insert(id) }
        stale.remove(item.videoId)
        endTransition()
        let next = Transition(videoId: item.videoId, stale: stale, requestedByQueue: true)
        transition = next
        currentHasPlayed = false
        guard let host, host.playQueueVideo(id: item.videoId, style: style) else {
            skip("could not be requested")
            return
        }
        loaded = QueueVideo(item)
        checkTask = Task { [weak self, checkInterval] in
            var checks = 0
            var wasOffline = false
            while true {
                try? await Task.sleep(for: checkInterval)
                guard !Task.isCancelled, let probe = await self?.host?.probeQueueVideo(id: item.videoId) else { return }
                guard !Task.isCancelled, let self, self.transition?.id == next.id else { return }
                switch probe {
                case .playing, .ready:
                    // Ready but paused is the user's choice, not a failure.
                    self.arrived()
                    return
                case .failed:
                    self.skip("is unavailable")
                    return
                case .offline:
                    wasOffline = true
                case .loading:
                    if wasOffline {
                        wasOffline = false
                        checks = 0
                        _ = self.host?.playQueueVideo(id: item.videoId, style: .keepCurrentView)
                        continue
                    }
                    checks += 1
                    if checks >= Self.checksBeforeSkipping {
                        self.gaveUp()
                        return
                    }
                }
            }
        }
    }

    private func arrived() {
        endTransition()
        failures = 0
        currentHasPlayed = true
    }

    private func gaveUp() {
        if let intruder = transition?.intruder {
            log("info", "another video started instead; the queue continues after it")
            endTransition()
            loaded = intruder
            takeDetour(intruder, played: true)
        } else {
            skip("did not start")
        }
    }

    private func skip(_ reason: String) {
        endTransition()
        failures += 1
        log("warn", "skipped \"\(store.currentItem?.title ?? "-")\": \(reason)")
        guard failures < store.total else {
            log("warn", "nothing in the queue would play; stopped")
            failures = 0
            return
        }
        advance(afterFailure: true)
    }

    private func endTransition() {
        checkTask?.cancel()
        checkTask = nil
        transition = nil
    }

    // MARK: Videos from outside the queue

    /// Makes `video` the current item. A current item that hasn't played yet keeps its turn.
    private func takeDetour(_ video: QueueVideo, played: Bool) {
        guard store.isActive else { return }
        if store.currentItem?.videoId != video.videoId {
            if let queued = store.item(videoId: video.videoId) {
                discardPendingDetour()
                if store.shuffleEnabled || !isUpcoming(queued) {
                    // Reopening a video that already played must not rewind the queue.
                    store.bringToCurrent(queued.id, beforeCurrent: !currentHasPlayed)
                } else {
                    store.makeCurrent(queued.id)
                }
            } else if pendingDetour != nil, pendingDetour == store.currentItemID {
                pendingDetour = store.replaceCurrent(with: video)
            } else {
                pendingDetour = store.insertCurrent(video, beforeCurrent: !currentHasPlayed)
            }
            currentHasPlayed = false
        }
        if played {
            currentHasPlayed = true
            pendingDetour = nil
        }
    }

    private func isUpcoming(_ item: QueueItem) -> Bool {
        guard let current = store.currentIndex,
              let index = store.items.firstIndex(where: { $0.id == item.id }) else { return false }
        return index > current
    }

    /// Drops a video that was opened but abandoned before it played.
    private func discardPendingDetour() {
        guard let id = pendingDetour else { return }
        pendingDetour = nil
        guard id == store.currentItemID else { return }
        // Without a following item, the one before it becomes current again, and that has played.
        currentHasPlayed = store.currentIndex == store.total - 1
        store.remove(itemID: id)
    }
}
