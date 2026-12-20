import AVFoundation
import UIKit
import WebKit

/// Keeps the web view's audio playing while Onlyu is in the background (Phase 3).
///
/// WebKit pauses or suspends web content when the app leaves the foreground. This keeper:
///  - on `willResignActive` (app still on screen) tells `background.js` to snapshot whether
///    the video was playing — the system pause that follows must not erase that fact;
///  - on `didEnterBackground` activates the `.playback` audio session, takes a background
///    task and calls `window.__onlyuBg.resume()` immediately and then every 150 ms for about
///    1 s (background.js also runs its own page-side self-heal interval in that window); the
///    background task itself is held until the app returns to the foreground (or ~30 s) so
///    WebKit can establish background audio before the app is suspended;
///  - on `didBecomeActive` tells `background.js` the background cycle is over;
///  - resumes playback after audio-session interruptions (calls, Siri, other audio apps)
///    when the system says `.shouldResume`.
@MainActor
final class BackgroundPlaybackKeeper {
    private static let leaveForegroundJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.leaveForeground && window.__onlyuBg.leaveForeground());}catch(e){return false;}})()"
    private static let enterForegroundJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.enterForeground && window.__onlyuBg.enterForeground());}catch(e){return false;}})()"
    private static let resumeJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.resume && window.__onlyuBg.resume());}catch(e){return false;}})()"
    private static let isPlayingJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.isPlaying && window.__onlyuBg.isPlaying());}catch(e){return false;}})()"
    private static let resumeAfterInterruptionJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.resumeAfterInterruption && window.__onlyuBg.resumeAfterInterruption());}catch(e){return false;}})()"

    /// Background resume cadence: one attempt immediately on `didEnterBackground`, then one
    /// every 150 ms until the 1 s transition window in background.js has passed. Keeping this
    /// window short means a pause from Dynamic Island / Control Center right after
    /// backgrounding is respected on the first press.
    private static let resumeInterval: Duration = .milliseconds(150)
    private static let resumeAttempts = 8

    /// How long the background task is held after backgrounding (independent of the 1 s resume
    /// window). Ending the task ~1 s after backgrounding let iOS suspend the app before
    /// WebKit's background audio was established: the video stayed `paused=false` in JS (so
    /// resume attempts reported success) while audio went silent. Holding the task for the
    /// whole ~30 s the system grants gives background audio time to take over; after that the
    /// `audio` background mode keeps the app running while media plays. The task is ended as
    /// soon as the app returns to the foreground, or by the expiration handler.
    private static let backgroundTaskTimeLimitSeconds = 28

    /// Returns the web view that currently owns playback (watch view when present, else browse).
    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore

    private var observers: [NSObjectProtocol] = []
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var resumeTask: Task<Void, Never>?
    private var taskExpiryTask: Task<Void, Never>?
    private var wasPlayingAtInterruption = false

    init(webViewProvider: @escaping () -> WKWebView?, diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics

        let center = NotificationCenter.default
        observers.append(center.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleWillResignActive() }
        })
        observers.append(center.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleDidBecomeActive() }
        })
        observers.append(center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleDidEnterBackground() }
        })
        observers.append(center.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleWillEnterForeground() }
        })
        observers.append(center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            Task { @MainActor in self?.handleInterruption(note) }
        })
    }

    deinit {
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    // MARK: Foreground / background

    /// Fires while the app is still on screen (lock button, Home, app switcher). The video has
    /// not been paused by the system yet, so this is the authoritative "was playing" snapshot.
    private func handleWillResignActive() {
        let activated = PlaybackAudioSession.activate()
        Task { [weak self] in
            guard let self else { return }
            let playing = await self.evaluateBool(Self.leaveForegroundJS)
            Log.background.debug("willResignActive: audioActive=\(activated, privacy: .public) leaveForeground -> \(playing, privacy: .public)")
            if !playing {
                self.diagnostics.appendLog(
                    script: "background",
                    level: "debug",
                    message: "left foreground (not playing; audioSession=\(activated))"
                )
            }
        }
    }

    /** Fires when the app is interactive again, or after a transient inactive state (Control Center). */
    private func handleDidBecomeActive() {
        endBackgroundTask()
        PlaybackAudioSession.activate()
        Task { [weak self] in
            guard let self else { return }
            _ = await self.evaluateBool(Self.enterForegroundJS)
            Log.background.debug("didBecomeActive: enterForeground")
        }
    }

    private func handleDidEnterBackground() {
        let activated = PlaybackAudioSession.activate()
        let hasTask = beginBackgroundTask()
        Log.background.info("didEnterBackground: audioActive=\(activated, privacy: .public) task=\(hasTask, privacy: .public)")
        diagnostics.appendLog(
            script: "background",
            level: "debug",
            message: "entered background (audioSession=\(activated), task=\(hasTask))"
        )

        resumeTask?.cancel()
        resumeTask = Task { [weak self] in
            var announcedResume = false
            for attempt in 1...Self.resumeAttempts {
                if attempt > 1 {
                    do {
                        try await Task.sleep(for: Self.resumeInterval)
                    } catch {
                        return
                    }
                }
                guard let self, !Task.isCancelled else { return }
                if attempt == 1 {
                    // Make sure the audio session is active right before WebKit is asked to play.
                    PlaybackAudioSession.activate()
                }
                let result = await self.evaluateBoolReportingErrors(Self.resumeJS, label: "resume#\(attempt)")
                if result.value {
                    Log.background.debug("background resume#\(attempt) -> true")
                    if !announcedResume {
                        announcedResume = true
                        self.diagnostics.appendLog(
                            script: "background",
                            level: "info",
                            message: "resumed playback after backgrounding"
                        )
                    }
                }
            }
            // Deliberately do NOT end the background task here: it is held until the app
            // returns (willEnterForeground) or the system expires it (~30 s), so WebKit has
            // time to hand audio over to background playback before the app can be suspended.
        }

        // Safety net: end the background task shortly before the system's own limit if the app
        // somehow never receives willEnterForeground. The system's expiration handler also
        // ends it.
        taskExpiryTask?.cancel()
        taskExpiryTask = Task { [weak self] in
            do {
                try await Task.sleep(for: .seconds(Self.backgroundTaskTimeLimitSeconds))
            } catch {
                return
            }
            guard let self, !Task.isCancelled else { return }
            Log.background.info("background task time limit reached")
            self.endBackgroundTask()
        }
    }

    private func handleWillEnterForeground() {
        Log.background.debug("willEnterForeground")
        endBackgroundTask()
        PlaybackAudioSession.activate()
    }

    // MARK: Audio-session interruptions

    private func handleInterruption(_ note: Notification) {
        guard let info = note.userInfo,
              let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }

        switch type {
        case .began:
            Log.background.info("audio interruption began")
            diagnostics.appendLog(script: "background", level: "info", message: "audio interruption began")
            Task { [weak self] in
                guard let self else { return }
                let playing = await self.evaluateBool(Self.isPlayingJS)
                self.wasPlayingAtInterruption = playing
                Log.background.debug("was playing at interruption: \(playing, privacy: .public)")
            }

        case .ended:
            let rawOptions = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
            let shouldResume = options.contains(.shouldResume)
            Log.background.info("audio interruption ended; shouldResume=\(shouldResume, privacy: .public)")
            diagnostics.appendLog(
                script: "background",
                level: "info",
                message: "audio interruption ended; shouldResume=\(shouldResume)"
            )

            let resume = wasPlayingAtInterruption
            wasPlayingAtInterruption = false
            guard shouldResume else { return }

            PlaybackAudioSession.activate()
            guard resume else { return }

            Task { [weak self] in
                guard let self else { return }
                let resumed = await self.evaluateBool(Self.resumeAfterInterruptionJS)
                Log.background.debug("interruption resume -> \(resumed, privacy: .public)")
                if resumed {
                    self.diagnostics.appendLog(
                        script: "background",
                        level: "info",
                        message: "resumed after audio interruption"
                    )
                }
            }

        @unknown default:
            break
        }
    }

    // MARK: Background task

    @discardableResult
    private func beginBackgroundTask() -> Bool {
        guard backgroundTask == .invalid else { return false }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Onlyu.KeepPlaying") { [weak self] in
            // Expiration handler: called shortly before the system suspends the app.
            Task { @MainActor in
                Log.background.info("background task expired")
                self?.diagnostics.appendLog(script: "background", level: "warn", message: "background task expired")
                self?.endBackgroundTask()
            }
        }
        return backgroundTask != .invalid
    }

    private func endBackgroundTask() {
        resumeTask?.cancel()
        resumeTask = nil
        taskExpiryTask?.cancel()
        taskExpiryTask = nil
        guard backgroundTask != .invalid else { return }
        let task = backgroundTask
        backgroundTask = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }

    // MARK: JS evaluation

    private func evaluateBool(_ script: String) async -> Bool {
        await evaluateBoolReportingErrors(script, label: nil).value
    }

    /// Evaluates a JS snippet returning a boolean. When `label` is set, errors are appended to
    /// diagnostics (throttled) so a failing background evaluation is visible in the app.
    private func evaluateBoolReportingErrors(_ script: String, label: String?) async -> (value: Bool, error: String?) {
        do {
            guard let webView = webViewProvider() else { return (false, "no web view") }
            let value = try await webView.evaluateJavaScript(script)
            if let number = value as? NSNumber { return (number.boolValue, nil) }
            return (value as? Bool ?? false, nil)
        } catch {
            let message = error.localizedDescription
            if let label {
                Log.background.error("\(label, privacy: .public) evaluate failed: \(message, privacy: .public)")
                let attempt = Int(label.dropFirst("resume#".count)) ?? 0
                if attempt <= 3 {
                    diagnostics.appendLog(
                        script: "background",
                        level: "warn",
                        message: "\(label) JS evaluate failed: \(message)"
                    )
                }
            }
            return (false, message)
        }
    }
}
