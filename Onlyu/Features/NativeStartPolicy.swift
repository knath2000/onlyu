import Foundation

/// Every rule about when the native player starts by itself. No UIKit or WebKit, so
/// `scripts/tests/queue` runs it on the Mac.
struct NativeStartPolicy {
    static let settingKey = "onlyu.native.always"

    /// The video already requested for, so one open makes one automatic request. It also keeps
    /// a choice of the web player to that one video.
    private(set) var attempted: String?

    /// The user opened a video, so it may be asked for again.
    mutating func opened() { attempted = nil }

    /// True once per video, when a request should be made now.
    mutating func claim(_ videoId: String, enabled: Bool) -> Bool {
        guard enabled, attempted != videoId else { return false }
        attempted = videoId
        return true
    }

    /// Whether the next video replaces the stream in the running player instead of closing it.
    func swapsInPlace(nativeActive: Bool, keepsView: Bool, enabled: Bool) -> Bool {
        nativeActive && keepsView && enabled
    }
}
