import AVFoundation
import UIKit
import WebKit

/// Keeps the web view's audio playing while Onlyu is in the background (Phase 3).
///
/// WebKit pauses or suspends web content when the app leaves the foreground. This keeper:
///  - on `willResignActive` (app still on screen) tells `background.js` to snapshot whether
///    the video was playing — the system pause that follows must not erase that fact — and
///    arms `BackgroundPauseGuard` so WebKit does not pause an inline video;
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
    /// One round trip, so a fast lock is less likely to beat the pause guard.
    /// 0 = not playing, 1 = playing, 2 = playing and WebKit's background pause may be skipped.
    private static let prepareDepartureJS = "(function(){try{var b=window.__onlyuBg;if(!(b&&b.prepareDeparture&&b.prepareDeparture()))return 0;return b.canSkipBackgroundPause&&b.canSkipBackgroundPause()?2:1;}catch(e){return 0;}})()"
    /// `keepWeb`: the web video keeps playing, so the page must not yield to native audio.
    private static func leaveForegroundJS(keepWeb: Bool) -> String {
        "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.leaveForeground && window.__onlyuBg.leaveForeground(\(keepWeb)));}catch(e){return false;}})()"
    }
    private static let enterForegroundJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.enterForeground && window.__onlyuBg.enterForeground());}catch(e){return false;}})()"
    private static let resumeJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.resume && window.__onlyuBg.resume());}catch(e){return false;}})()"
    private static let interruptionBeganJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.interruptionBegan && window.__onlyuBg.interruptionBegan());}catch(e){return false;}})()"
    private static let hasPlayableVideoJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.hasPlayableVideo && window.__onlyuBg.hasPlayableVideo());}catch(e){return false;}})()"
    private static let resumeAfterInterruptionJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.resumeAfterInterruption && window.__onlyuBg.resumeAfterInterruption());}catch(e){return false;}})()"

    private static let expectNextVideoJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.expectNextVideo && window.__onlyuBg.expectNextVideo());}catch(e){return false;}})()"

    /// Background resume cadence: one attempt immediately on `didEnterBackground`, then one
    /// every 150 ms until the 1 s transition window in background.js has passed. Keeping this
    /// window short means a pause from Dynamic Island / Control Center right after
    /// backgrounding is respected on the first press.
    /// Covers the extended 3 s transition window in background.js (system pauses can land
    /// ~1.5 s after willResignActive as WebKit enters the background).
    private static let resumeInterval: Duration = .milliseconds(150)
    private static let resumeAttempts = 20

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
    private let nativeHandoff: NativeAudioHandoff
    private let pauseGuard: BackgroundPauseGuard
    /// Lock-screen remote commands while the web `<video>` (not the native handoff) is audible.
    private let webFallbackRemote: WebFallbackRemoteControl

    private var observers: [NSObjectProtocol] = []
    private var backgroundTask: UIBackgroundTaskIdentifier = .invalid
    /// Keeps the app running through the silence between two videos.
    private var nextVideoTask: UIBackgroundTaskIdentifier = .invalid
    private var resumeTask: Task<Void, Never>?
    private var taskExpiryTask: Task<Void, Never>?
    private var wasPlayingAtInterruption = false
    private var lifecycleGeneration = 0
    private var interruptionGeneration = 0
    private var enteredBackground = false
    /// The page was told the app is leaving, and still has to hear that it is back.
    private var pageToldLeaving = false
    /// While the native player owns playback this keeper only tracks where the app is.
    var isNativeVideoActive: () -> Bool = { false }

    init(
        webViewProvider: @escaping () -> WKWebView?,
        diagnostics: DiagnosticsStore,
        nativeHandoff: NativeAudioHandoff,
        nowPlaying: NowPlayingCenter,
        pauseGuard: BackgroundPauseGuard
    ) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        self.nativeHandoff = nativeHandoff
        self.pauseGuard = pauseGuard
        self.webFallbackRemote = WebFallbackRemoteControl(
            webViewProvider: webViewProvider,
            diagnostics: diagnostics,
            nativeHandoff: nativeHandoff,
            nowPlaying: nowPlaying
        )
        webFallbackRemote.onPaused = { pauseGuard.deliverSkipped(reason: "remote pause") }

        let center = NotificationCenter.default
        observers.append(center.addObserver(
            forName: UIApplication.willResignActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleWillResignActive() }
        })
        observers.append(center.addObserver(
            forName: UIApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleDidBecomeActive() }
        })
        observers.append(center.addObserver(
            forName: UIApplication.didEnterBackgroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleDidEnterBackground() }
        })
        observers.append(center.addObserver(
            forName: UIApplication.willEnterForegroundNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            MainActor.assumeIsolated { self?.handleWillEnterForeground() }
        })
        observers.append(center.addObserver(
            forName: AVAudioSession.interruptionNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            Task { @MainActor in self?.handleInterruption(note) }
        })
        observers.append(center.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] note in
            Task { @MainActor in self?.handleRouteChange(note) }
        })
        observers.append(center.addObserver(
            forName: AVAudioSession.mediaServicesWereResetNotification,
            object: AVAudioSession.sharedInstance(),
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.handleMediaServicesReset() }
        })
    }

    deinit {
        for observer in observers {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    // MARK: Foreground / background

    private func audioSessionStatus(_ activated: Bool) -> String {
        if activated { return "audioSession=ok" }
        let detail = PlaybackAudioSession.lastErrorDescription ?? "unknown"
        return "audioSession=failed(\(detail))"
    }

    /// Inactivity can be temporary (including opening the app switcher). Snapshot intent
    /// without yielding playback or changing the audio session until background entry.
    private func handleWillResignActive() {
        lifecycleGeneration += 1
        let generation = lifecycleGeneration
        enteredBackground = false
        pauseGuard.disarm()
        guard !isNativeVideoActive() else { return }
        pageToldLeaving = true
        Task { [weak self] in
            guard let self, !self.enteredBackground, self.lifecycleGeneration == generation else { return }
            let state = await self.evaluateNumber(Self.prepareDepartureJS)
            guard self.lifecycleGeneration == generation else { return }
            let playing = state > 0
            if state == 2, let webView = self.webViewProvider() { self.pauseGuard.arm(webView) }
            self.diagnostics.appendLog(
                script: "background",
                level: "debug",
                message: "willResignActive: departure snapshot playing=\(playing)"
            )
        }
    }

    /** Fires when the app is interactive again, or after a transient inactive state (Control Center). */
    private func handleDidBecomeActive() {
        lifecycleGeneration += 1
        let generation = lifecycleGeneration
        pauseGuard.disarm()
        resumeTask?.cancel()
        endBackgroundTask()
        endNextVideoTask()
        // Deliberately do NOT activate the audio session in the foreground: an active,
        // non-mixed main-process session interrupted WebKit's audio when the watch video
        // unmuted (audio interruption .began -> WebKit paused the video). Activation happens
        // on willResignActive / didEnterBackground and after interruptions end.
        // Mute/pause the native player and ask the page to re-sync before WebKit returns.
        let wasBackground = enteredBackground
        enteredBackground = false
        // The native player keeps its exclusive session, and the web video stays paused. It may
        // have taken over while the app was away, from a page that still thinks it is.
        let tellPage = pageToldLeaving
        pageToldLeaving = false
        guard !isNativeVideoActive() else {
            if tellPage { webViewProvider()?.evaluateJavaScript(Self.enterForegroundJS, completionHandler: nil) }
            return
        }
        if wasBackground {
            nativeHandoff.didBecomeActive()
            webFallbackRemote.uninstall()
        }
        // Drop any exclusive handoff session and return to the inactive mixable baseline so
        // WebKit's foreground audio is not interrupted and the lock screen Now Playing is
        // handed back to the web video.
        let wasExclusive = PlaybackAudioSession.isExclusive
        // The HLS test player owns the exclusive session; deactivating it would pause it.
        if wasBackground, !NativeVideoSpikeFeature.isHLSPlayerActive { PlaybackAudioSession.restoreForeground() }
        diagnostics.appendLog(
            script: "background",
            level: "debug",
            message: "didBecomeActive (audio session restored to inactive mixable, wasExclusive=\(wasExclusive ? 1 : 0))"
        )
        Task { [weak self] in
            guard let self, self.lifecycleGeneration == generation else { return }
            _ = await self.evaluateBool(Self.enterForegroundJS)
            Log.background.debug("didBecomeActive: enterForeground")
        }
    }

    private func handleDidEnterBackground() {
        guard !enteredBackground else { return }
        enteredBackground = true
        let generation = lifecycleGeneration
        guard !isNativeVideoActive() else {
            diagnostics.appendLog(script: "background", level: "debug", message: "entered background (native player)")
            return
        }
        // Read once: the native handoff and the page must agree on who keeps playing.
        let keepWeb = pauseGuard.isArmed
        let activated = PlaybackAudioSession.activate()
        if keepWeb {
            nativeHandoff.standDown()
        } else {
            nativeHandoff.willResignActive()
        }
        let session = audioSessionStatus(activated)
        let hasTask = beginBackgroundTask()
        Log.background.info("didEnterBackground: \(session, privacy: .public) task=\(hasTask, privacy: .public)")
        diagnostics.appendLog(
            script: "background",
            level: "debug",
            message: "entered background (\(session), task=\(hasTask))"
        )

        Task { [weak self] in
            guard let self, self.enteredBackground, self.lifecycleGeneration == generation else { return }
            let playing = await self.evaluateBool(Self.leaveForegroundJS(keepWeb: keepWeb))
            guard self.enteredBackground, self.lifecycleGeneration == generation else { return }
            let hasVideo = playing ? true : await self.evaluateBool(Self.hasPlayableVideoJS)
            guard self.enteredBackground, self.lifecycleGeneration == generation else { return }
            // The paused web video must not take the lock screen from the HLS test player.
            if hasVideo, !NativeVideoSpikeFeature.isHLSPlayerActive { self.webFallbackRemote.install() }
        }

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
        // The session was already activated when leaving the foreground; re-activating here
        // is unnecessary and would leave it active while the user is back in the foreground.
    }

    // MARK: Audio-session interruptions / route changes

    private func handleRouteChange(_ note: Notification) {
        guard !isNativeVideoActive() else { return }
        let raw = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
        let reason = AVAudioSession.RouteChangeReason(rawValue: raw).map(String.init(describing:)) ?? String(raw)
        let detail = "audio route change reason=\(reason) (\(raw)) session=\(PlaybackAudioSession.statusText())"
        Log.background.debug("\(detail, privacy: .public)")
        diagnostics.appendLog(script: "background", level: "debug", message: detail)
        if AVAudioSession.RouteChangeReason(rawValue: raw) == .oldDeviceUnavailable {
            handleExternalOutputLost(note)
        }
    }

    /// Unplugging headphones pauses playback instead of moving it to the speaker, and it stays
    /// paused until the user presses play.
    private func handleExternalOutputLost(_ note: Notification) {
        let previous = note.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
        let builtIn: Set<AVAudioSession.Port> = [.builtInSpeaker, .builtInReceiver]
        if let previous, previous.outputs.allSatisfy({ builtIn.contains($0.portType) }) { return }

        // A disconnect can also arrive as an interruption; do not resume when that one ends.
        interruptionGeneration += 1
        wasPlayingAtInterruption = false

        let away = enteredBackground
        let owner: String
        if nativeHandoff.pauseForRouteLoss() {
            owner = "native"
            pauseGuard.deliverSkipped(reason: "route lost")
        } else if webFallbackRemote.pauseForRouteLoss() {
            owner = "web-remote"
        } else {
            owner = "web"
            let js = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.routeLost && window.__onlyuBg.routeLost(\(away)));}catch(e){return false;}})()"
            Task { [weak self] in
                _ = await self?.evaluateBool(js)
                if away { self?.pauseGuard.deliverSkipped(reason: "route lost") }
            }
        }
        diagnostics.appendLog(
            script: "background",
            level: "info",
            message: "external output lost -> pausing (\(owner), away=\(away ? 1 : 0))"
        )
    }

    private func handleMediaServicesReset() {
        let detail = "audio media services reset; session before=\(PlaybackAudioSession.statusText())"
        Log.background.info("\(detail, privacy: .public)")
        diagnostics.appendLog(script: "background", level: "info", message: detail)
        // Re-assert the session we intended (exclusive during a native handoff, otherwise the
        // background baseline). A native handoff's own refresh loop also re-asserts each tick.
        if PlaybackAudioSession.isExclusive {
            PlaybackAudioSession.activateExclusive()
        } else {
            PlaybackAudioSession.activate()
        }
    }

    private func handleInterruption(_ note: Notification) {
        guard !isNativeVideoActive(), let info = note.userInfo,
              let rawType = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: rawType) else { return }

        let session = AVAudioSession.sharedInstance()
        let category = session.category.rawValue
        let mode = session.mode.rawValue
        let otherAudio = session.isOtherAudioPlaying

        switch type {
        case .began:
            interruptionGeneration += 1
            let generation = interruptionGeneration
            wasPlayingAtInterruption = false
            let reasonRaw = (info[AVAudioSessionInterruptionReasonKey] as? NSNumber)?.uintValue
            let reasonText = reasonRaw.map(String.init) ?? "none"
            let nativePrepared = nativeHandoff.isPrepared
            Log.background.info("audio interruption began; reason=\(reasonText, privacy: .public) category=\(category, privacy: .public) mode=\(mode, privacy: .public) otherAudio=\(otherAudio, privacy: .public) nativePrepared=\(nativePrepared, privacy: .public)")
            diagnostics.appendLog(
                script: "background",
                level: "info",
                message: "audio interruption began (reason=\(reasonText) category=\(category) mode=\(mode) otherAudio=\(otherAudio) nativePrepared=\(nativePrepared ? 1 : 0))"
            )
            Task { [weak self] in
                guard let self else { return }
                let playing = await self.evaluateBool(Self.interruptionBeganJS)
                guard self.interruptionGeneration == generation else { return }
                self.wasPlayingAtInterruption = playing
                self.diagnostics.appendLog(
                    script: "background",
                    level: "info",
                    message: "interruption began: wasPlaying=\(playing ? 1 : 0) nativePrepared=\(self.nativeHandoff.isPrepared ? 1 : 0)"
                )
                Log.background.debug("was playing at interruption: \(playing, privacy: .public)")
            }

        case .ended:
            interruptionGeneration += 1
            let rawOptions = info[AVAudioSessionInterruptionOptionKey] as? UInt ?? 0
            let options = AVAudioSession.InterruptionOptions(rawValue: rawOptions)
            let shouldResume = options.contains(.shouldResume)
            Log.background.info("audio interruption ended; shouldResume=\(shouldResume, privacy: .public) rawOptions=\(rawOptions, privacy: .public) category=\(category, privacy: .public) mode=\(mode, privacy: .public)")
            diagnostics.appendLog(
                script: "background",
                level: "info",
                message: "audio interruption ended; shouldResume=\(shouldResume) rawOptions=\(rawOptions) category=\(category) mode=\(mode)"
            )

            let resume = wasPlayingAtInterruption
            wasPlayingAtInterruption = false
            guard shouldResume else { return }

            PlaybackAudioSession.activate()
            if nativeHandoff.ownsRemoteCommands {
                nativeHandoff.resumeAfterInterruption()
                return
            }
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

    /// Lock screen "previous" with nowhere to go back to.
    func restartVideo() {
        webFallbackRemote.remoteRestart()
    }

    /// Native playback stopped off screen (ended or failed). The page never heard the app
    /// leave, so it is told now, then the web player gets the lock screen.
    func takeOverFromNative() {
        guard enteredBackground else { return }
        holdForNextVideo()
        pageToldLeaving = true
        webViewProvider()?.evaluateJavaScript(Self.leaveForegroundJS(keepWeb: true), completionHandler: nil)
        webFallbackRemote.videoWillChange()
        webFallbackRemote.install()
    }

    /// The native player is taking over: the web lock screen controls go.
    func yieldToNative() {
        resumeTask?.cancel()
        webFallbackRemote.uninstall()
    }

    /// The lock screen asked for another video, or the queue moved on. Off screen the web
    /// player takes over, and a paused or finished state from the old video must not stick.
    func willSwitchVideo() {
        guard enteredBackground else { return }
        holdForNextVideo()
        nativeHandoff.releaseForVideoChange()
        webFallbackRemote.videoWillChange()
        webFallbackRemote.install()
        // Sent directly so it reaches the page before the navigation that follows.
        webViewProvider()?.evaluateJavaScript(Self.expectNextVideoJS, completionHandler: nil)
    }

    /// A video ended. Off screen nothing is audible until the next one loads, so iOS could
    /// suspend the app in between.
    func holdForNextVideo() {
        guard enteredBackground, nextVideoTask == .invalid else { return }
        nextVideoTask = UIApplication.shared.beginBackgroundTask(withName: "Onlyu.NextVideo") { [weak self] in
            MainActor.assumeIsolated { self?.endNextVideoTask() }
        }
    }

    /// The hold outlasts the first `playing` so background audio can establish itself.
    func nextVideoStarted() {
        let task = nextVideoTask
        guard task != .invalid else { return }
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(3))
            guard let self, self.nextVideoTask == task else { return }
            self.endNextVideoTask()
        }
    }

    private func endNextVideoTask() {
        guard nextVideoTask != .invalid else { return }
        let task = nextVideoTask
        nextVideoTask = .invalid
        UIApplication.shared.endBackgroundTask(task)
    }

    // MARK: JS evaluation

    private func evaluateNumber(_ script: String) async -> Int {
        guard let webView = webViewProvider(),
              let value = try? await webView.evaluateJavaScript(script) as? NSNumber else { return 0 }
        return value.intValue
    }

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
