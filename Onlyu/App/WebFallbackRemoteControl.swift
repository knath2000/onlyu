import AVFoundation
import UIKit
import WebKit

/// Lock-screen / Control Center remote commands for the web-fallback path.
///
/// When the native AVPlayer handoff does not own playback (no audio candidate, handoff aborted,
/// or not prepared), the audible source is WebKit's `<video>` in the watch web view. The bare
/// mixable background session does not install `MPRemoteCommandCenter` handlers and is not
/// eligible to own Now Playing, so a pause press on the lock screen is lost. This controller
/// owns the lock screen for that path:
///   - upgrades to the non-mixable exclusive session (`PlaybackAudioSession.activateExclusive()`)
///     and publishes `MPNowPlayingInfoCenter` metadata/state from the page every 500 ms, or every
///     2 s once nothing has happened for 30 s;
///   - attaches to `NowPlayingCenter` and forwards play/pause/toggle/seek to
///     `background.js`'s `remotePause()` / `remotePlay()` / `remoteToggle()` / `remoteSeek(t)`,
///     which mark an explicit user pause so the background transition logic never overrides it.
///
/// While the native handoff is active its own handlers own the commands; this controller
/// declines (and does not evaluate JS / publish Now Playing) so the two never fight.
@MainActor
final class WebFallbackRemoteControl: RemotePlaybackHandling {
    private static let pauseJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remotePause && window.__onlyuBg.remotePause());}catch(e){return false;}})()"
    private static let playJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remotePlay && window.__onlyuBg.remotePlay());}catch(e){return false;}})()"
    private static let restartJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remoteRestart && window.__onlyuBg.remoteRestart());}catch(e){return false;}})()"
    private static let nowPlayingJS = """
    (function(){try{
      var v=document.querySelector('video.html5-main-video')||document.querySelector('video');
      var ms=(navigator.mediaSession&&navigator.mediaSession.metadata)||null;
      var title=(ms&&ms.title)||document.title||'';
      title=title.replace(/\\s*-\\s*YouTube\\s*$/,'');
      var artist=(ms&&ms.artist)||'';
      var duration=(v&&isFinite(v.duration))?Number(v.duration):0;
      var elapsed=(v&&isFinite(v.currentTime))?Number(v.currentTime):0;
      var playing=!!(v&&!v.paused&&!v.ended);
      var rate=(v&&isFinite(v.playbackRate))?Number(v.playbackRate):1;
      var key=new URLSearchParams(location.search).get('v')||location.pathname;
      return JSON.stringify({title:String(title),artist:String(artist),duration:duration,elapsed:elapsed,playing:playing,rate:rate,videoKey:key});
    }catch(e){return '';}})()
    """

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let nativeHandoff: NativeAudioHandoff
    private let nowPlaying: NowPlayingCenter

    private var refreshTask: Task<Void, Never>?
    private static let fastInterval = Duration.milliseconds(500)
    private static let slowInterval = Duration.seconds(2)
    /// How long the fast cadence lasts after install or the last thing that happened.
    private static let fastWindow = Duration.seconds(30)
    private var fastUntil = ContinuousClock.now
    private var sleepingSlow = false
    /// Play state and video of the last published snapshot, to notice changes made in the page.
    private var lastObserved: String?
    private var active = false
    private var nowPlayingLoggedKey: String?
    private var lastExclusiveOK: Bool?
    private var commandGeneration = 0
    private var commandTask: Task<Void, Never>?
    private var remotePaused = false
    /// The page has carried out a pause from the lock screen or a headphone disconnect.
    var onPaused: (() -> Void)?
    private var lastPublishedPlaying = true
    private var lastVideoKey = ""
    private var pausedVideoKey = ""

    init(
        webViewProvider: @escaping () -> WKWebView?,
        diagnostics: DiagnosticsStore,
        nativeHandoff: NativeAudioHandoff,
        nowPlaying: NowPlayingCenter
    ) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        self.nativeHandoff = nativeHandoff
        self.nowPlaying = nowPlaying
        observeAudioSession()
    }

    private func observeAudioSession() {
        let center = NotificationCenter.default
        let session = AVAudioSession.sharedInstance()
        _ = center.addObserver(forName: AVAudioSession.interruptionNotification,
                               object: session, queue: .main) { [weak self] _ in
            Task { @MainActor in self?.noteActivity() }
        }
        _ = center.addObserver(forName: AVAudioSession.routeChangeNotification,
                               object: session, queue: .main) { [weak self] note in
            let raw = (note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt) ?? 0
            // The loop's own session re-assert can post a category change.
            guard AVAudioSession.RouteChangeReason(rawValue: raw) != .categoryChange else { return }
            Task { @MainActor in self?.noteActivity() }
        }
    }

    /// Something happened: go back to the fast cadence, without waiting out a slow sleep.
    private func noteActivity() {
        guard active else { return }
        fastUntil = .now + Self.fastWindow
        if sleepingSlow {
            log("remote-control: refresh every 0.5 s", level: "debug")
            startRefresh()
        }
    }

    var isActive: Bool { active }

    /// Check whether any video in the watch web view is currently in native PiP.
    private func isPiPActive() async -> Bool {
        guard let wv = webViewProvider() else { return false }
        let js = """
        (function(){
          try {
            // A PiP that is being closed because the app was left still needs our controls.
            var fs = window.__onlyuFs;
            if (fs && fs.isDroppingPiP && fs.isDroppingPiP()) return false;
            if (document.pictureInPictureElement) return true;
            var v = document.querySelectorAll('video');
            for (var i = 0; i < v.length; i++) {
              var m = v[i].webkitPresentationMode;
              if (m === 'picture-in-picture' || m === 'minimized') return true;
            }
          } catch (e) {}
          return false;
        })()
        """
        return await withCheckedContinuation { cont in
            wv.evaluateJavaScript(js) { result, _ in
                cont.resume(returning: (result as? Bool) == true)
            }
        }
    }

    /// Called when the app leaves the foreground with web playback in control (or as a
    /// fallback that will take over if the native handoff aborts).
    func install() {
        guard !active else { return }
        let gen = commandGeneration + 1
        commandGeneration = gen
        Task { [weak self] in
            guard let self else { return }
            let pipActive = await self.isPiPActive()
            // The user may have come back during that query. Taking the exclusive session in the
            // foreground would make WebKit pause the video.
            guard !self.active, self.commandGeneration == gen,
                  UIApplication.shared.applicationState != .active else {
                self.log("remote-control: install dropped (superseded or app active)")
                return
            }
            if pipActive {
                self.log("remote-control: skipped (Picture-in-Picture active)", level: "info")
                return
            }
            self.active = true
            self.remotePaused = false
            self.pausedVideoKey = ""
            self.lastVideoKey = ""
            self.lastPublishedPlaying = true
            self.lastObserved = nil
            self.fastUntil = .now + Self.fastWindow
            self.nowPlaying.attach(.web, self)
            // Build 39: the mixable session cannot receive lock-screen remote commands. Upgrade
            // to the non-mixable exclusive category so Onlyu owns Now Playing for the web video.
            let exclusiveOK = PlaybackAudioSession.activateExclusive()
            self.lastExclusiveOK = exclusiveOK
            self.log("remote-control: installed (web fallback) exclusive=\(exclusiveOK ? 1 : 0) " +
                "session=\(PlaybackAudioSession.statusText())",
                level: exclusiveOK ? "info" : "warn")
            self.startRefresh()
            await self.publishNowPlayingNow()
        }
    }

    /// Called on returning to the foreground: drop our targets, clear Now Playing and stop
    /// refreshing. Restoring the foreground session is done by BackgroundPlaybackKeeper.
    func uninstall() {
        // Bump first: an `install()` still waiting on the page is not `active` yet.
        commandGeneration += 1
        guard active else { return }
        active = false
        commandTask?.cancel()
        commandTask = nil
        refreshTask?.cancel()
        refreshTask = nil
        nowPlaying.detach(.web)
        nowPlayingLoggedKey = nil
        log("remote-control: removed")
    }

    /// Another video is about to load: a pause or command meant for this one no longer applies.
    func videoWillChange() {
        guard active else { return }
        commandGeneration += 1
        commandTask?.cancel()
        commandTask = nil
        remotePaused = false
        pausedVideoKey = ""
        lastPublishedPlaying = true
        noteActivity()
    }

    private func startRefresh() {
        refreshTask?.cancel()
        sleepingSlow = false
        refreshTask = Task { @MainActor [weak self] in
            var wasSlow = false
            while !Task.isCancelled {
                guard let pause = self.map({ $0.nextRefreshPause(wasSlow: &wasSlow) }) else { return }
                do { try await Task.sleep(for: pause) } catch { return }
                guard let self, !Task.isCancelled, self.active else { return }
                self.sleepingSlow = false
                guard !self.nativeOwnsPlayback else { continue }
                // Re-assert the exclusive session each tick: WebKit may reset the shared
                // category/deactivation on backgrounding.
                let wasExclusive = PlaybackAudioSession.categoryIsExclusive
                let ok = PlaybackAudioSession.activateExclusive()
                if self.lastExclusiveOK != ok || (!wasExclusive && ok) {
                    self.lastExclusiveOK = ok
                    self.log("remote-control: exclusive session re-asserted ok=\(ok ? 1 : 0) " +
                        "session=\(PlaybackAudioSession.statusText())", level: ok ? "info" : "warn")
                }
                await self.publishNowPlayingNow()
            }
        }
    }

    private func nextRefreshPause(wasSlow: inout Bool) -> Duration {
        let slow = ContinuousClock.now >= fastUntil
        if slow != wasSlow {
            wasSlow = slow
            log("remote-control: refresh every \(slow ? "2" : "0.5") s", level: "debug")
        }
        sleepingSlow = slow
        return slow ? Self.slowInterval : Self.fastInterval
    }

    /// The native handoff owns lock-screen commands while it is actually handling playback.
    private var nativeOwnsPlayback: Bool { nativeHandoff.ownsRemoteCommands }

    // MARK: Now Playing info from the web player

    private struct NowPlayingSnapshot {
        let title: String
        let artist: String
        let duration: Double
        let elapsed: Double
        let rate: Double
        let playing: Bool
        let videoKey: String
    }

    private func queryNowPlaying() async -> NowPlayingSnapshot? {
        guard let webView = webViewProvider() else { return nil }
        do {
            let value = try await webView.evaluateJavaScript(Self.nowPlayingJS)
            guard let json = value as? String, let data = json.data(using: .utf8),
                  let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else {
                return nil
            }
            let title = obj["title"] as? String ?? ""
            let artist = obj["artist"] as? String ?? ""
            let duration = (obj["duration"] as? NSNumber)?.doubleValue ?? 0
            let elapsed = (obj["elapsed"] as? NSNumber)?.doubleValue ?? 0
            let rate = (obj["rate"] as? NSNumber)?.doubleValue ?? 1
            let playing = (obj["playing"] as? NSNumber)?.boolValue ?? (obj["playing"] as? Bool ?? false)
            return NowPlayingSnapshot(
                title: title,
                artist: artist,
                duration: duration.isFinite ? max(0, duration) : 0,
                elapsed: elapsed.isFinite ? max(0, elapsed) : 0,
                rate: rate.isFinite && rate > 0 ? rate : 1,
                playing: playing,
                videoKey: obj["videoKey"] as? String ?? ""
            )
        } catch {
            return nil
        }
    }

    private func publishNowPlayingNow() async {
        guard active, !nativeOwnsPlayback else { return }
        let generation = commandGeneration
        guard let snap = await queryNowPlaying() else { return }
        guard active, !nativeOwnsPlayback, generation == commandGeneration else { return }
        if remotePaused, !pausedVideoKey.isEmpty, !snap.videoKey.isEmpty, snap.videoKey != pausedVideoKey {
            remotePaused = false
            pausedVideoKey = ""
        }
        if remotePaused, pausedVideoKey.isEmpty { pausedVideoKey = snap.videoKey }
        lastVideoKey = snap.videoKey
        let playing = snap.playing && !remotePaused
        lastPublishedPlaying = playing
        let observed = "\(playing ? 1 : 0)|\(snap.videoKey)"
        if let lastObserved, lastObserved != observed { noteActivity() }
        lastObserved = observed
        let entry = NowPlayingEntry(videoId: snap.videoKey, title: snap.title, artist: snap.artist,
                                    duration: snap.duration, elapsed: snap.elapsed,
                                    rate: playing ? snap.rate : 0, defaultRate: snap.rate)
        guard nowPlaying.publish(entry, from: .web) else { return }

        let key = "\(playing ? 1 : 0)|\(snap.title)|\(String(format: "%.2f", snap.rate))"
        if nowPlayingLoggedKey != key {
            nowPlayingLoggedKey = key
            log("now playing: published title=\"\(String(snap.title.prefix(48)))\" " +
                "artist=\"\(String(snap.artist.prefix(32)))\" state=\(playing ? "playing" : "paused") " +
                "duration=\(String(format: "%.1f", snap.duration)) elapsed=\(String(format: "%.2f", snap.elapsed)) " +
                "rate=\(String(format: "%.2f", snap.rate)) session=\(PlaybackAudioSession.statusText())")
        }
    }

    // MARK: Remote command handlers

    func remotePlay() {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: play ignored (native handoff active)")
            return
        }
        setRemotePlayback(playing: true)
    }

    func remotePause() {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: pause ignored (native handoff active)")
            return
        }
        setRemotePlayback(playing: false)
    }

    func remoteRestart() {
        guard active, !nativeOwnsPlayback else { return }
        setRemotePlayback(playing: true, script: Self.restartJS, label: "restart")
    }

    /// The headphones (or another external output) disconnected. Returns false when this
    /// controller does not own playback.
    func pauseForRouteLoss() -> Bool {
        guard active, !nativeOwnsPlayback else { return false }
        setRemotePlayback(playing: false)
        return true
    }

    func remoteToggle() {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: toggle ignored (native handoff active)")
            return
        }
        setRemotePlayback(playing: remotePaused || !lastPublishedPlaying)
    }

    private func setRemotePlayback(playing: Bool, script: String? = nil, label: String? = nil) {
        remotePaused = !playing
        pausedVideoKey = playing ? "" : lastVideoKey
        lastPublishedPlaying = playing
        noteActivity()
        commandGeneration += 1
        let generation = commandGeneration
        let label = label ?? (playing ? "play" : "pause")
        let script = script ?? (playing ? Self.playJS : Self.pauseJS)
        log("remote-control: \(label) received (web fallback); intent latched")
        let previous = commandTask
        commandTask = Task { @MainActor [weak self] in
            await previous?.value
            guard let self, !Task.isCancelled, self.active, !self.nativeOwnsPlayback,
                  self.commandGeneration == generation else { return }
            await self.evaluatePlaybackCommand(script, label: label, generation: generation)
        }
    }

    private func evaluatePlaybackCommand(_ script: String, label: String, generation: Int) async {
        guard let webView = webViewProvider() else {
            log("remote-control: \(label) failed (no web view)", level: "warn")
            return
        }
        for attempt in 1...2 {
            guard active, !nativeOwnsPlayback, commandGeneration == generation else { return }
            do {
                let value = try await webView.evaluateJavaScript(script)
                let handled = (value as? NSNumber)?.boolValue ?? (value as? Bool ?? false)
                log("remote-control: \(label) JS attempt=\(attempt) handled=\(handled)")
                if handled {
                    if script == Self.pauseJS { onPaused?() }
                    await publishNowPlayingNow()
                    return
                }
            } catch {
                log("remote-control: \(label) JS failed: \(error.localizedDescription)", level: "warn")
            }
            if attempt == 1 { try? await Task.sleep(for: .milliseconds(100)) }
        }
    }

    func remoteSeek(to position: Double) {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: seek ignored (native handoff active)")
            return
        }
        let t = position.isFinite ? max(0, position) : 0
        noteActivity()
        let js = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remoteSeek && window.__onlyuBg.remoteSeek(\(t)));}catch(e){return false;}})()"
        evaluateRemote(js, label: "seek(\(String(format: "%.1f", t)))")
    }

    private func evaluateRemote(_ script: String, label: String) {
        log("remote-control: \(label) received (web fallback)")
        Task { [weak self] in
            guard let self else { return }
            guard self.active, !self.nativeOwnsPlayback else { return }
            guard let webView = self.webViewProvider() else {
                self.log("remote-control: \(label) failed (no web view)")
                return
            }
            do {
                let value = try await webView.evaluateJavaScript(script)
                let handled = (value as? NSNumber)?.boolValue ?? (value as? Bool ?? false)
                self.log("remote-control: \(label) -> \(handled ? "handled" : "not handled")")
                if handled { await self.publishNowPlayingNow() }
            } catch {
                self.log("remote-control: \(label) JS failed: \(error.localizedDescription)")
            }
        }
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "background", level: level, message: String(message.prefix(480)))
        Log.log(script: "background", level: level, message: message)
    }
}
