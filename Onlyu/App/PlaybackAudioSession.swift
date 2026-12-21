import AVFoundation

/// Owns the app-wide audio session so the web view's media can keep playing
/// while Onlyu is in the background. Paired with `UIBackgroundModes: audio`
/// in Config/Info.plist. See docs/ARCHITECTURE.md §7.
enum PlaybackAudioSession {
    /// Last category/activation error, mirrored into diagnostics by `BackgroundPlaybackKeeper`.
    private(set) static var lastErrorDescription: String?

    /// Sets the category once at launch but leaves the session inactive in the foreground:
    /// an already-active, non-mixed main-process session interrupted WebKit's audible playback
    /// when the watch video unmuted (foreground pause + AVAudioSession interruption .began).
    /// `activate()` is called at the background transition (willResignActive / didEnterBackground).
    /// Safe to call repeatedly.
    static func configure() {
        let session = AVAudioSession.sharedInstance()
        do {
            // .mixWithOthers lets the main-process session activate at willResignActive without
            // interrupting WebKit's already-playing audio (device log: activating at
            // willResignActive fired audio interruption .began with otherAudio=false).
            try session.setCategory(.playback, mode: .moviePlayback, options: [.mixWithOthers])
        } catch {
            lastErrorDescription = "setCategory: \(error.localizedDescription)"
            NSLog("[Onlyu] audio session category failed: \(error.localizedDescription)")
        }
    }

    /// Re-activates the session after an interruption or before background playback.
    @discardableResult
    static func activate() -> Bool {
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            lastErrorDescription = nil
            return true
        } catch {
            lastErrorDescription = "setActive: \(error.localizedDescription)"
            NSLog("[Onlyu] audio session activation failed: \(error.localizedDescription)")
            return false
        }
    }
}
