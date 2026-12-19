import AVFoundation

/// Owns the app-wide audio session so the web view's media can keep playing
/// while Onlyu is in the background. Paired with `UIBackgroundModes: audio`
/// in Config/Info.plist. See docs/ARCHITECTURE.md §7.
enum PlaybackAudioSession {
    /// Sets the category once at launch. Safe to call repeatedly.
    static func configure() {
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [])
        } catch {
            NSLog("[Onlyu] audio session category failed: \(error.localizedDescription)")
        }
    }

    /// Re-activates the session after an interruption or before background playback.
    @discardableResult
    static func activate() -> Bool {
        do {
            try AVAudioSession.sharedInstance().setActive(true)
            return true
        } catch {
            NSLog("[Onlyu] audio session activation failed: \(error.localizedDescription)")
            return false
        }
    }
}
