import AVFoundation
import UIKit
import WebKit

/// Keeps the web view's audio playing while Onlyu is in the background (Phase 3).
///
/// WebKit pauses or suspends web content when the app leaves the foreground. This keeper:
///  - activates the `.playback` audio session and takes a background task on `didEnterBackground`;
///  - calls `window.__onlyuBg.resume()` a few times during the first 2.5 s (background.js
///    handles the visibility spoof and the pause safety net);
///  - re-activates the session when returning to the foreground and resumes playback after
///    audio-session interruptions (calls, Siri, other audio apps) when the system says
///    `.shouldResume`.
@MainActor
final class BackgroundPlaybackKeeper {
    private static let resumeJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.resume && window.__onlyuBg.resume());}catch(e){return false;}})()"
    private static let isPlayingJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.isPlaying && window.__onlyuBg.isPlaying());}catch(e){return false;}})()"
    private static let resumeAfterInterruptionJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.resumeAfterInterruption && window.__onlyuBg.resumeAfterInterruption());}catch(e){return false;}})()"

    /// Step delays after entering the background; cumulative 0.15 s, 0.5 s, 1.2 s, 2.5 s.
    private static let resumeStepDelays: [Duration] = [
        .milliseconds(150),
        .milliseconds(350),
        .milliseconds(700),
        .milliseconds(1300),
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

    // MARK: Background / foreground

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
