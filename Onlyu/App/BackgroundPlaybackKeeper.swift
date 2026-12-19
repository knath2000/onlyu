import AVFoundation
import UIKit
import WebKit

/// Keeps the web view's audio playing while Onlyu is in the background (Phase 3).
///
/// WebKit pauses or suspends web content when the app leaves the foreground. This keeper:
///  - on `willResignActive` (app still on screen) tells `background.js` to snapshot whether
///    the video was playing — the system pause that follows must not erase that fact;
///  - on `didEnterBackground` activates the `.playback` audio session, takes a background
///    task and calls `window.__onlyuBg.resume()` a few times over the first ~4.5 s;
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

    /// Step delays after entering the background; cumulative 0.15, 0.5, 1.0, 1.8, 3.0, 4.5 s.
    private static let resumeStepDelays: [Duration] = [
        .milliseconds(150),
        .milliseconds(350),
        .milliseconds(500),
        .milliseconds(800),
        .milliseconds(1200),
        .milliseconds(1500),
    ]

    private let webView: WKWebView
    private let diagnostics: DiagnosticsStore

    private var observers: [NSObjectProtocol] = []
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    private var resumeTask: Task<Void, Never>?
    private var wasPlayingAtInterruption = false

    init(webView: WKWebView, diagnostics: DiagnosticsStore) {
        self.webView = webView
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
        PlaybackAudioSession.activate()
        Task { [weak self] in
            guard let self else { return }
            let playing = await self.evaluateBool(Self.leaveForegroundJS)
            Log.background.debug("willResignActive: leaveForeground -> \(playing, privacy: .public)")
            if playing {
                self.diagnostics.appendLog(script: "background", level: "debug", message: "left foreground while playing")
            }
        }
    }

    /** Fires when the app is interactive again, or after a transient inactive state (Control Center). */
    private func handleDidBecomeActive() {
        Task { [weak self] in
            guard let self else { return }
            _ = await self.evaluateBool(Self.enterForegroundJS)
            Log.background.debug("didBecomeActive: enterForeground")
        }
    }

    private func handleDidEnterBackground() {
        Log.background.info("didEnterBackground: activating audio session and resuming playback")
        PlaybackAudioSession.activate()
        beginBackgroundTask()

        resumeTask?.cancel()
        resumeTask = Task { [weak self] in
            for delay in Self.resumeStepDelays {
                do {
                    try await Task.sleep(for: delay)
                } catch {
                    return
                }
                guard let self, !Task.isCancelled else { return }
                let resumed = await self.evaluateBool(Self.resumeJS)
                Log.background.debug("background resume attempt -> \(resumed, privacy: .public)")
                if resumed {
                    self.diagnostics.appendLog(
                        script: "background",
                        level: "info",
                        message: "resumed playback after backgrounding"
                    )
                }
            }
            self?.endBackgroundTask()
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

    private func beginBackgroundTask() {
        guard backgroundTask == .invalid else { return }
        backgroundTask = UIApplication.shared.beginBackgroundTask(withName: "Onlyu.KeepPlaying") { [weak self] in
            // Expiration handler: called shortly before the system suspends the app.
            Task { @MainActor in
                Log.background.info("background task expired")
                self?.endBackgroundTask()
            }
        }
    }

    private func endBackgroundTask() {
        resumeTask?.cancel()
        resumeTask = nil
        guard backgroundTask != .invalid else { return }
        let task = backgroundTask
        backgroundTask = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }

    // MARK: JS evaluation

    private func evaluateBool(_ script: String) async -> Bool {
        do {
            let value = try await webView.evaluateJavaScript(script)
            if let number = value as? NSNumber { return number.boolValue }
            return value as? Bool ?? false
        } catch {
            return false
        }
    }
}
