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

    init(_ item: QueueItem) {
        self.init(
            videoId: item.videoId,
            title: item.title,
            channel: item.channel,
            duration: item.duration,
            thumbnailURL: item.thumbnailURL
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
/// "Queue • 2/4" exactly like the app; `advance()` moves `currentItemID` forward and returns
/// `nil` after the last item. A video is only ever in the queue once.
///
/// This type only edits the list. `QueueCoordinator` decides when.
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
        /// True when `nowPlaying` was added as the current item.
        let seededNowPlaying: Bool
    }

    @Published private(set) var items: [QueueItem] = []
    @Published private(set) var currentItemID: UUID?
    @Published var repeatEnabled = false {
        didSet { if oldValue != repeatEnabled { save() } }
    }
    @Published var shuffleEnabled = false {
        didSet { if oldValue != shuffleEnabled { save() } }
    }

    private struct Persisted: Encodable {
        var version: Int = 1
        var items: [QueueItem]
        var currentItemID: UUID?
        var repeatEnabled: Bool?
        var shuffleEnabled: Bool?
    }

    private struct Loaded: Decodable {
        /// An unreadable entry becomes nil instead of failing the whole queue.
        struct Entry: Decodable {
            let item: QueueItem?
            init(from decoder: Decoder) throws { item = try? QueueItem(from: decoder) }
        }
        var items: [Entry]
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
    @discardableResult
    func add(_ video: QueueVideo, placement: Placement, nowPlaying: QueueVideo?) -> AddResult {
        let hadCurrent = currentItem != nil
        var seededNowPlaying = false

        // Seed the currently playing video as the queue's current item.
        if !hadCurrent, let nowPlaying, !nowPlaying.videoId.isEmpty, nowPlaying.videoId != video.videoId {
            let seed = QueueItem(video: nowPlaying)
            items.insert(seed, at: 0)
            currentItemID = seed.id
            seededNowPlaying = true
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
        return AddResult(item: item, startPlayback: startPlayback, seededNowPlaying: seededNowPlaying)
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

    func item(videoId: String) -> QueueItem? {
        items.first { $0.videoId == videoId }
    }

    /// Makes a queued item current where it is, so playback continues from there.
    func makeCurrent(_ itemID: UUID) {
        guard currentItemID != itemID, items.contains(where: { $0.id == itemID }) else { return }
        currentItemID = itemID
        save()
    }

    /// Moves a queued item next to the current one and makes it current, so everything that
    /// was upcoming still is.
    func bringToCurrent(_ itemID: UUID, beforeCurrent: Bool) {
        guard currentItemID != itemID, let from = items.firstIndex(where: { $0.id == itemID }) else { return }
        let item = items.remove(at: from)
        items.insert(item, at: currentIndex.map { beforeCurrent ? $0 : $0 + 1 } ?? 0)
        currentItemID = itemID
        save()
    }

    /// Adds a video from outside the queue as the current item.
    func insertCurrent(_ video: QueueVideo, beforeCurrent: Bool) -> UUID {
        let item = QueueItem(video: video)
        items.insert(item, at: currentIndex.map { beforeCurrent ? $0 : $0 + 1 } ?? 0)
        currentItemID = item.id
        save()
        return item.id
    }

    func replaceCurrent(with video: QueueVideo) -> UUID? {
        guard let index = currentIndex else { return nil }
        let item = QueueItem(video: video)
        items[index] = item
        currentItemID = item.id
        save()
        return item.id
    }

    /// Fills in details the player knows better than the menu the video was added from.
    func refresh(_ video: QueueVideo) {
        guard let index = items.firstIndex(where: { $0.videoId == video.videoId }) else { return }
        var item = items[index]
        item.merge(video)
        guard item != items[index] else { return }
        items[index] = item
        save()
    }

    /// Whether `advance()` would return an item.
    var hasNext: Bool {
        guard let index = currentIndex else { return false }
        return repeatEnabled || index + 1 < items.count
    }

    /// The video `advance()` would move to: "" when it is only picked then (shuffle, or a new
    /// round), nil after the last one.
    var nextPreview: String? {
        guard hasNext, let index = currentIndex else { return nil }
        return !shuffleEnabled && index + 1 < items.count ? items[index + 1].videoId : ""
    }

    /// Moves to the next item and returns it, or nil after the last one. Shuffle picks among
    /// the items that haven't played; repeat starts another round once they all have.
    func advance() -> QueueItem? {
        guard let index = currentIndex else { return nil }
        let upcoming = items[(index + 1)...]
        if !upcoming.isEmpty {
            guard let next = shuffleEnabled ? upcoming.randomElement() : upcoming.first else { return nil }
            if shuffleEnabled {
                bringToCurrent(next.id, beforeCurrent: false)
            } else {
                makeCurrent(next.id)
            }
        } else if repeatEnabled {
            if shuffleEnabled {
                let last = items[index].id
                items.shuffle()
                // Never the same video twice in a row.
                if items.count > 1, items[0].id == last { items.swapAt(0, items.count - 1) }
            }
            currentItemID = items[0].id
            save()
        } else {
            return nil
        }
        return currentItem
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

    /// Drag-and-drop reorder: `itemID` takes the place of `targetID`, so a row dragged down
    /// lands after the target and one dragged up lands before it.
    /// The current (playing) row never moves, and upcoming rows never move above it.
    func move(itemID: UUID, onto targetID: UUID) {
        guard itemID != targetID, itemID != currentItemID,
              let from = items.firstIndex(where: { $0.id == itemID }),
              let target = items.firstIndex(where: { $0.id == targetID }) else { return }
        let moved = items.remove(at: from)
        items.insert(moved, at: max(target, (currentIndex ?? -1) + 1))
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
            let persisted = try decoder.decode(Loaded.self, from: data)
            items = persisted.items.compactMap(\.item).filter { $0.videoId.isYouTubeVideoID }
            if items.count < persisted.items.count {
                Log.queue.error("dropped \(persisted.items.count - self.items.count, privacy: .public) unreadable queue item(s)")
            }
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
