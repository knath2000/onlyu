import Observation
import UIKit

struct VideoChapter: Decodable, Equatable {
    var title: String
    /// Seconds.
    var start: Double
}

/// YouTube's preview sheets: a grid of small frames, one every `interval` seconds.
struct VideoStoryboard: Decodable, Equatable {
    var width: Int
    var height: Int
    var columns: Int
    var rows: Int
    var count: Int
    var interval: Double
    /// Sheet address with `$M` for the sheet number.
    var url: String

    /// The sheet and the frame's rectangle in it for a position.
    func frame(at time: Double, duration: Double) -> (url: URL, rect: CGRect)? {
        guard width > 0, height > 0, columns > 0, rows > 0, count > 0 else { return nil }
        let step = interval > 0 ? interval : duration / Double(count)
        guard step > 0, time.isFinite else { return nil }
        let index = min(count - 1, max(0, Int(time / step)))
        let perSheet = columns * rows
        guard let sheet = URL(string: url.replacingOccurrences(of: "$M", with: String(index / perSheet))) else { return nil }
        let cell = index % perSheet
        return (sheet, CGRect(x: (cell % columns) * width, y: (cell / columns) * height,
                              width: width, height: height))
    }
}

struct VideoSuggestion: Decodable, Equatable {
    var id: String
    var title: String
}

/// What `native-player.js` `details()` reads from the page's own data.
struct VideoDetails: Decodable, Equatable {
    var videoId: String
    var chapters: [VideoChapter]
    var storyboard: VideoStoryboard?
    var upNext: VideoSuggestion?
    var likeState: String?
    var counts: VideoCounts?
    var autoCaption: AutoCaption?
}

/// YouTube's automatic track, which the stream doesn't carry; its lines come from the page.
struct AutoCaption: Decodable, Equatable {
    var language: String
    var name: String
}

/// One line of automatic captions: `[start, end, text]`, in seconds.
struct CaptionCue: Decodable, Equatable {
    var start: Double
    var end: Double
    var text: String

    init(from decoder: Decoder) throws {
        var values = try decoder.unkeyedContainer()
        start = try values.decode(Double.self)
        end = try values.decode(Double.self)
        text = try values.decode(String.self)
    }
}

/// As YouTube's own buttons show them; empty when they show none.
struct VideoCounts: Decodable, Equatable {
    var likes: String
    var comments: String
}

struct VideoQuality: Equatable {
    /// The short side, as YouTube labels it.
    var height: Int
    var size: CGSize
}

/// What the overlay does. `NativePlayer` answers, or `PagePlayer` while the page draws the picture.
@MainActor
protocol NativePlayerControls: AnyObject {
    func togglePlay()
    func skip(by seconds: Double)
    func beginScrub()
    func scrub(to time: Double)
    func endScrub(at time: Double)
    func holdFast(_ held: Bool)
    func previousVideo()
    func nextVideo()
    func cancelUpNext()
    func minimise()
    func togglePiP()
    func toggleFullscreen()
    func setFullscreen(_ fullscreen: Bool)
    func toggleCaptions()
    func toggleAutoplay()
    func showSheet(_ sheet: NativePlayerSheet)
    func setSpeed(_ speed: Float)
    func setQuality(_ height: Int)
    func setHigherQuality()
    func setDataSaver()
    func selectCaption(_ index: Int?)
    func selectAudio(_ index: Int)
    func setLoop(_ loop: Bool)
    func setVoiceBoost(_ on: Bool)
    func setLocked(_ locked: Bool)
    func useWebPlayer()
    /// Full screen's action row.
    func rate(_ like: Bool)
    func openPanel(_ panel: NativePlayerPanel)
    func setZoomed(_ zoomed: Bool)
    func setAlwaysNative(_ always: Bool)
    /// The miniplayer card.
    func expandCard()
    func closeCard()
}

/// The page's own panels, opened below the inline player.
enum NativePlayerPanel: String { case comments, save, more }

enum NativePlayerSheet { case settings, captions, chapters }

/// State shared by the inline and full screen views of the native player.
@MainActor
@Observable
final class NativePlayerModel {
    static let autoplayKey = "onlyu.native.autoplay"
    /// 1440 or 2160 when picked, for later videos too. 0 is neither.
    static let highQualityKey = "onlyu.native.quality"
    /// That pick came from "Higher picture quality" rather than the Advanced list.
    static let higherKey = "onlyu.native.quality.higher"
    static let voiceBoostKey = "onlyu.native.voiceBoost"
    static let captionsOnKey = "onlyu.native.captions.on"
    static let captionsLanguageKey = "onlyu.native.captions.language"

    var time: Double = 0
    var duration: Double = 0
    var buffered: Double = 0
    var isPlaying = false
    var isBuffering = false
    var hasEnded = false
    var controlsVisible = true
    var isLocked = false
    var isFullscreen = false
    var isPiP = false
    var pipPossible = false
    var insets = UIEdgeInsets.zero
    var isLandscape = false
    /// What can be done with the video, by who draws its picture.
    var features = PlayerFeatures()
    /// The miniplayer card: only play, pause and close.
    var isCard = false
    /// Lines of the automatic track while it is on, and the ones showing now.
    var cues: [CaptionCue] = []
    var captionText = ""
    var alwaysNative = UserDefaults.standard.object(forKey: NativeStartPolicy.settingKey) as? Bool ?? true
    /// Landscape only: the picture fills the screen, cropped.
    var isZoomed = false
    var title = ""
    var channel = ""
    var likeState = "none"
    var counts = VideoCounts(likes: "", comments: "")
    /// The queue's next video, "" when the queue decides only then, nil when there is no queue.
    var queuedNext: String?
    var showsRemaining = false
    var chapters: [VideoChapter] = []
    var storyboard: VideoStoryboard?
    var upNext: VideoSuggestion?
    /// Seconds left before autoplay moves on.
    var countdown: Int?
    var qualities: [VideoQuality] = []
    /// 2160 and 1440, when the page has them (NativeHighResPlayback).
    var highQualities: [Int] = []
    /// 0 is Auto.
    var quality = 0
    /// "Higher picture quality" is picked, for later videos too.
    var picksHigher = UserDefaults.standard.bool(forKey: NativePlayerModel.higherKey)
    /// "Data saver" is picked, for this video.
    var savesData = false
    /// What is on screen now, 0 until known.
    var playingHeight = 0
    var speed: Float = 1
    var captions: [String] = []
    var caption: Int?
    var audioTracks: [String] = []
    var audioTrack = 0
    var loops = false
    var voiceBoost = UserDefaults.standard.bool(forKey: NativePlayerModel.voiceBoostKey)
    var autoplay = UserDefaults.standard.object(forKey: NativePlayerModel.autoplayKey) as? Bool ?? true
    var scrubTime: Double?
    var preview: UIImage?
    /// Signed total of the last double taps.
    var skipFeedback = 0
    var isFast = false

    /// The controls are about to show, so what they show has to be up to date.
    @ObservationIgnored var onShowControls: (() -> Void)?

    private var hideTask: Task<Void, Never>?
    private var sheets: [URL: CGImage] = [:]
    private var loadingSheets: Set<URL> = []
    private let session = URLSession(configuration: .ephemeral)

    var position: Double { scrubTime ?? time }

    var chapter: VideoChapter? {
        chapters.last { $0.start <= position + 0.25 }
    }

    /// Shows the controls, and hides them after 3 seconds of playback.
    /// The next video is loading into the same player.
    func clearVideo() {
        title = ""
        channel = ""
        time = 0
        duration = 0
        buffered = 0
        chapters = []
        storyboard = nil
        upNext = nil
        likeState = "none"
        counts = VideoCounts(likes: "", comments: "")
        captions = []
        caption = nil
        cues = []
        captionText = ""
        audioTracks = []
        audioTrack = 0
        qualities = []
        highQualities = []
        quality = 0
        savesData = false
        playingHeight = 0
        preview = nil
        scrubTime = nil
        countdown = nil
        hasEnded = false
        isBuffering = true
        sheets = [:]
    }

    /// What the page knows of the video. Anything it doesn't say stays as it was.
    func show(_ details: VideoDetails) {
        if !details.chapters.isEmpty { chapters = details.chapters }
        if let storyboard = details.storyboard { self.storyboard = storyboard }
        if let upNext = details.upNext { self.upNext = upNext }
        if let like = details.likeState { likeState = like }
        if let counts = details.counts { self.counts = counts }
    }

    func showControls() {
        controlsVisible = true
        onShowControls?()
        scheduleHide()
    }

    func hideControls() {
        hideTask?.cancel()
        controlsVisible = false
    }

    func scheduleHide() {
        hideTask?.cancel()
        hideTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard !Task.isCancelled, let self else { return }
            if self.isPlaying, self.scrubTime == nil { self.controlsVisible = false }
        }
    }

    func updatePreview(at time: Double) {
        guard let frame = storyboard?.frame(at: time, duration: duration) else {
            preview = nil
            return
        }
        if let sheet = sheets[frame.url] {
            preview = sheet.cropping(to: frame.rect).map { UIImage(cgImage: $0) }
            return
        }
        guard !loadingSheets.contains(frame.url) else { return }
        loadingSheets.insert(frame.url)
        let url = frame.url
        Task { [weak self] in
            guard let self else { return }
            let data = try? await self.session.data(from: url).0
            self.loadingSheets.remove(url)
            guard let image = data.flatMap({ UIImage(data: $0)?.cgImage }) else { return }
            self.sheets[url] = image
            if let time = self.scrubTime { self.updatePreview(at: time) }
        }
    }

    static func clock(_ seconds: Double) -> String {
        let total = max(0, Int(seconds.isFinite ? seconds : 0))
        let (h, m, s) = (total / 3600, total / 60 % 60, total % 60)
        return h > 0 ? String(format: "%d:%02d:%02d", h, m, s) : String(format: "%d:%02d", m, s)
    }
}
