/// What Onlyu's controls offer, by who draws the picture and whether the video is live. No UIKit, so
/// `scripts/tests/queue` runs it on the Mac.
struct PlayerFeatures: Equatable {
    var isLive = false
    /// YouTube's page draws the picture, not AVPlayer (PagePlayer).
    var isPagePicture = false
    /// An ad, a warning, a sign-in prompt or an error: only YouTube's own buttons can answer it.
    var needsPage = false

    var canSeek: Bool { !isLive }
    var hasSpeed: Bool { !isLive }
    var canLoop: Bool { !isLive }
    var hasAirPlay: Bool { !isPagePicture }
    var hasVoiceBoost: Bool { !isPagePicture }
    var hasAudioTracks: Bool { !isPagePicture }
    /// Spreading two fingers fills a landscape screen with the picture.
    var canFill: Bool { !isPagePicture }
    var onlyChevron: Bool { needsPage }
}

/// What follows a video that the page played to its end. YouTube's own autoplay is cancelled by the page.
enum VideoEnd {
    case queue, upNext, stay

    static func after(queueAdvances: Bool, autoplay: Bool) -> VideoEnd {
        queueAdvances ? .queue : autoplay ? .upNext : .stay
    }
}
