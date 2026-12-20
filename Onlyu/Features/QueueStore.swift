import Combine
import Foundation

/// A video as reported by `queue-bridge.js` over the bridge (not yet persisted).
struct QueueVideo: Equatable {
    var videoId: String
    var title: String?
    var channel: String?
    var duration: TimeInterval?
    var thumbnailURL: URL?

    init(videoId: String, title: String? = nil, channel: String? = nil, duration: TimeInterval? = nil, thumbnailURL: URL? = nil) {
        self.videoId = videoId
        self.title = title
        self.channel = channel
        self.duration = duration
        self.thumbnailURL = thumbnailURL
    }

    init(_ info: QueueVideoInfo) {
        self.init(
            videoId: info.videoId,
            title: info.title,
            channel: info.channel,
            duration: info.duration,
            thumbnailURL: info.thumbnailURL.flatMap(URL.init(string:))
        )
    }
}

/// One entry in the native queue. `id` is a stable per-entry UUID (the same video can be
/// re-queued after it has played), `videoId` is YouTube's id.
struct QueueItem: Codable, Identifiable, Equatable {
    let id: UUID
    let videoId: String
    var title: String
    var channel: String?
    var duration: TimeInterval?
    var thumbnailURL: URL?
    var addedAt: Date

    init(
        id: UUID = UUID(),
        videoId: String,
        title: String,
        channel: String? = nil,
        duration: TimeInterval? = nil,
        thumbnailURL: URL? = nil,
        addedAt: Date = Date()
    ) {
        self.id = id
        self.videoId = videoId
        self.title = title
        self.channel = channel
        self.duration = duration
        self.thumbnailURL = thumbnailURL
        self.addedAt = addedAt
    }

    init(video: QueueVideo, addedAt: Date = Date()) {
        let trimmedTitle = (video.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        self.init(
            videoId: video.videoId,
            title: trimmedTitle.isEmpty ? video.videoId : trimmedTitle,
            channel: video.channel,
            duration: (video.duration ?? 0) > 0 ? video.duration : nil,
            thumbnailURL: video.thumbnailURL,
            addedAt: addedAt
        )
    }

    static func defaultThumbnail(for videoId: String) -> URL {
        URL(string: "https://i.ytimg.com/vi/\(videoId)/hqdefault.jpg") ?? URL(string: "https://i.ytimg.com")!
    }

    var displayThumbnailURL: URL {
        thumbnailURL ?? Self.defaultThumbnail(for: videoId)
    }

    /// "3:28" / "1:02:05" from the duration in seconds.
    var durationText: String? {
        guard let duration, duration.isFinite, duration >= 1 else { return nil }
        let total = Int(duration.rounded())
        let hours = total / 3600
        let minutes = (total % 3600) / 60
        let seconds = total % 60
        if hours > 0 { return String(format: "%d:%02d:%02d", hours, minutes, seconds) }
        return String(format: "%d:%02d", minutes, seconds)
    }

    mutating func merge(_ video: QueueVideo) {
        let trimmedTitle = (video.title ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedTitle.isEmpty { title = trimmedTitle }
        if let channel = video.channel, !channel.isEmpty { self.channel = channel }
        if let duration = video.duration, duration > 0 { self.duration = duration }
        if let thumbnailURL = video.thumbnailURL { self.thumbnailURL = thumbnailURL }
    }
}

/// Native queue state (Phase 5). Spec: docs/ARCHITECTURE.md §7.
///
/// The queue mirrors YouTube Premium's mobile queue: the currently playing video is part of
/// the list (highlighted in the sheet), "Play next in queue" inserts right after it and
/// "Play last in queue" appends to the end. `items` keeps the videos that have already
/// played in this queue session before the current one, so the header can show
/// "Queue • 2/4" exactly like the app; auto-advance moves `currentItemID` forward and
/// `advanceAfterEnded(videoId:)` returns `nil` once the last item has finished (the caller
/// then clears the queue and hands playback back to YouTube's own autoplay).
///
/// Persisted as JSON at `Application Support/Onlyu/queue.json`.
@MainActor
final class QueueStore: ObservableObject {
    enum Placement {
        case next
        case last
    }

    struct AddResult: Equatable {
        let item: QueueItem
        /// True when the added video became the current item of an empty queue and nothing
        /// was playing yet (the caller should start playback).
        let startPlayback: Bool
    }

    @Published private(set) var items: [QueueItem] = []
    @Published private(set) var currentItemID: UUID?
    @Published var repeatEnabled = false {
        didSet { if oldValue != repeatEnabled { save() } }
    }
    @Published var shuffleEnabled = false {
        didSet { if oldValue != shuffleEnabled { save() } }
    }

    private struct Persisted: Codable {
        var version: Int = 1
        var items: [QueueItem]
        var currentItemID: UUID?
        var repeatEnabled: Bool?
        var shuffleEnabled: Bool?
    }

    private let fileURL: URL
    private let fileManager: FileManager
    private let encoder: JSONEncoder
    private let decoder: JSONDecoder

    init(fileURL: URL? = nil, fileManager: FileManager = .default) {
        self.fileManager = fileManager
        self.fileURL = fileURL ?? Self.defaultFileURL(fileManager: fileManager)
        encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        encoder.dateEncodingStrategy = .iso8601
        decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        load()
    }

    static func defaultFileURL(fileManager: FileManager = .default) -> URL {
        let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
        return base
            .appendingPathComponent("Onlyu", isDirectory: true)
            .appendingPathComponent("queue.json", isDirectory: false)
    }

    // MARK: Derived state

    var isActive: Bool { !items.isEmpty }

    var currentIndex: Int? {
        guard let currentItemID else { return nil }
        return items.firstIndex { $0.id == currentItemID }
    }

    var currentItem: QueueItem? {
        guard let index = currentIndex else { return nil }
        return items[index]
    }

    /// 1-based position of the current item for "Queue • position/total" (YouTube's header).
    var position: Int {
        if let index = currentIndex { return index + 1 }
        return items.isEmpty ? 0 : 1
    }

    var total: Int { items.count }

    var positionText: String {
        items.isEmpty ? "0/0" : "\(position)/\(total)"
    }

    // MARK: Mutations

    /// Adds a video from the three-dot menu. `nowPlaying` is the video currently in the
    /// web player, if any; it seeds the queue as the current item so the sheet shows the
    /// playing video first, like YouTube Premium.
    func add(_ video: QueueVideo, placement: Placement, nowPlaying: QueueVideo?) -> AddResult {
        let hadCurrent = currentItem != nil

        // Seed the currently playing video as the queue's current item.
        if !hadCurrent, let nowPlaying, !nowPlaying.videoId.isEmpty, nowPlaying.videoId != video.videoId {
            let seed = QueueItem(video: nowPlaying, addedAt: Date())
            if let index = currentIndex {
                items.insert(seed, at: index)
            } else {
                items.insert(seed, at: 0)
            }
            currentItemID = seed.id
        }

        let item: QueueItem
        if let existingIndex = items.firstIndex(where: { $0.videoId == video.videoId && $0.id != currentItemID }) {
            // Already queued: refresh its metadata and move it to the requested slot
            // instead of creating a duplicate.
            var existing = items.remove(at: existingIndex)
            existing.merge(video)
            insert(existing, placement: placement)
            item = existing
        } else if let currentIndex, items[currentIndex].videoId == video.videoId {
            // The video is already the current item: just refresh it.
            var current = items[currentIndex]
            current.merge(video)
            items[currentIndex] = current
            item = current
        } else {
            let fresh = QueueItem(video: video, addedAt: Date())
            if items.isEmpty {
                items = [fresh]
                currentItemID = fresh.id
            } else {
                if currentItemID == nil { currentItemID = items.first?.id }
                insert(fresh, placement: placement)
            }
            item = fresh
        }

        save()

        let startPlayback = nowPlaying == nil && !hadCurrent && currentItem?.id == item.id
        return AddResult(item: item, startPlayback: startPlayback)
    }

    private func insert(_ item: QueueItem, placement: Placement) {
        switch placement {
        case .last:
            items.append(item)
        case .next:
            if let index = currentIndex {
                items.insert(item, at: min(index + 1, items.count))
            } else {
                items.insert(item, at: 0)
            }
        }
    }

    /// Makes a specific queue entry the current item (tap in the sheet).
    func play(itemID: UUID) {
        guard let index = items.firstIndex(where: { $0.id == itemID }) else { return }
        guard currentItemID != itemID else { return }
        currentItemID = itemID
        save()
    }

    /// Keeps the current marker aligned when the web player starts a video that is already
    /// in the queue (e.g. the user tapped it in YouTube's own UI).
    func syncCurrent(videoId: String?) {
        guard let videoId, !videoId.isEmpty else { return }
        // Prefer the first matching entry at or after the current one so the history before
        // the current item is not jumped over when the same video appears twice.
        let start = currentIndex ?? 0
        let candidates = Array(items[start...]) + Array(items[..<start])
        guard let match = candidates.first(where: { $0.videoId == videoId }) else { return }
        guard currentItemID != match.id else { return }
        currentItemID = match.id
        save()
    }

    /// Called when the web player reports `ended`. Returns the item to play next, or `nil`
    /// when the queue is exhausted (no repeat) — the caller then clears the queue and lets
    /// YouTube autoplay as usual.
    func advanceAfterEnded(videoId: String?) -> QueueItem? {
        guard !items.isEmpty else { return nil }

        let endedId = (videoId?.isEmpty == false) ? videoId : currentItem?.videoId
        if let endedId, let endedIndex = items.firstIndex(where: { $0.videoId == endedId }) {
            currentItemID = items[endedIndex].id
        }

        let next: QueueItem?
        if let index = currentIndex {
            let upcoming = index + 1 < items.count ? Array(items[(index + 1)...]) : []
            if shuffleEnabled {
                if let pick = upcoming.randomElement() {
                    next = pick
                } else if repeatEnabled {
                    let others = items.filter { $0.id != items[index].id }
                    next = others.randomElement() ?? items[index]
                } else {
                    next = nil
                }
            } else if let pick = upcoming.first {
                next = pick
            } else if repeatEnabled {
                next = items.count > 1 ? items[0] : items[index]
            } else {
                next = nil
            }
        } else {
            // No current item (queue loaded without one): start from the first / a random one.
            next = shuffleEnabled ? items.randomElement() : items.first
        }

        guard let next else { return nil }
        currentItemID = next.id
        save()
        return next
    }

    /// Removes a queued video. Removing the current item promotes the next one (normally
    /// the UI only offers removal for non-current rows).
    func remove(itemID: UUID) {
        guard let index = items.firstIndex(where: { $0.id == itemID }) else { return }
        let wasCurrent = currentItemID == items[index].id
        items.remove(at: index)
        if wasCurrent {
            if index < items.count {
                currentItemID = items[index].id
            } else if let last = items.last {
                currentItemID = last.id
            } else {
                currentItemID = nil
            }
        }
        save()
    }

    /// Drag-and-drop reorder: move `itemID` so it sits just before `targetID`.
    /// The current (playing) row never moves, and upcoming rows never move above it.
    func move(itemID: UUID, before targetID: UUID) {
        guard itemID != targetID, itemID != currentItemID else { return }
        guard let from = items.firstIndex(where: { $0.id == itemID }) else { return }
        let moved = items.remove(at: from)
        var insertAt = items.firstIndex(where: { $0.id == targetID }) ?? items.count
        if let currentIndex, insertAt <= currentIndex {
            insertAt = min(currentIndex + 1, items.count)
        }
        items.insert(moved, at: min(max(0, insertAt), items.count))
        save()
    }

    func clear() {
        guard !items.isEmpty || currentItemID != nil || repeatEnabled || shuffleEnabled else { return }
        items = []
        currentItemID = nil
        repeatEnabled = false
        shuffleEnabled = false
        save()
    }

    // MARK: Persistence

    private func load() {
        guard fileManager.fileExists(atPath: fileURL.path) else { return }
        do {
            let data = try Data(contentsOf: fileURL)
            let persisted = try decoder.decode(Persisted.self, from: data)
            items = persisted.items
            if let id = persisted.currentItemID, items.contains(where: { $0.id == id }) {
                currentItemID = id
            } else {
                currentItemID = items.first?.id
            }
            repeatEnabled = persisted.repeatEnabled ?? false
            shuffleEnabled = persisted.shuffleEnabled ?? false
            Log.queue.info("loaded queue with \(self.items.count, privacy: .public) item(s)")
        } catch {
            Log.queue.error("failed to load queue: \(error.localizedDescription, privacy: .public)")
            items = []
            currentItemID = nil
            repeatEnabled = false
            shuffleEnabled = false
        }
    }

    private func save() {
        do {
            let directory = fileURL.deletingLastPathComponent()
            try fileManager.createDirectory(at: directory, withIntermediateDirectories: true)
            let persisted = Persisted(
                items: items,
                currentItemID: currentItemID,
                repeatEnabled: repeatEnabled,
                shuffleEnabled: shuffleEnabled
            )
            let data = try encoder.encode(persisted)
            try data.write(to: fileURL, options: .atomic)
            Log.queue.debug("saved queue with \(self.items.count, privacy: .public) item(s)")
        } catch {
            Log.queue.error("failed to save queue: \(error.localizedDescription, privacy: .public)")
        }
    }
}
