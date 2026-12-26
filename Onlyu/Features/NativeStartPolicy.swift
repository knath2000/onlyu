import Foundation

/// Every rule about when the native player starts by itself. No UIKit or WebKit, so
/// `scripts/tests/queue` runs it on the Mac.
struct NativeStartPolicy {
    static let settingKey = "onlyu.native.always"

    /// YouTube asked for a bot check or refused the request: no automatic requests until the
    /// next launch. The button still works.
    private(set) var blocked = false
    /// The video already requested for, so one open makes one request.
    private(set) var attempted: String?

    /// The user opened a video, so it may be asked for again.
    mutating func opened() { attempted = nil }

    /// True once per video, when a request should be made now.
    mutating func claim(_ videoId: String, enabled: Bool) -> Bool {
        guard enabled, !blocked, attempted != videoId else { return false }
        attempted = videoId
        return true
    }

    mutating func answered(http: Int, status: String, reason: String) {
        if http == 403 || http == 429 || (status == "LOGIN_REQUIRED" && reason.lowercased().contains("bot")) {
            blocked = true
        }
    }

    /// Whether the next video replaces the stream in the running player instead of closing it.
    func swapsInPlace(nativeActive: Bool, keepsView: Bool, enabled: Bool) -> Bool {
        nativeActive && keepsView && enabled && !blocked
    }
}
