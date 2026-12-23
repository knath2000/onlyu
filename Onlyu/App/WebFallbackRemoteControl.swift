import MediaPlayer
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
///     and publishes `MPNowPlayingInfoCenter` metadata/state from the page every 500 ms;
///   - installs `MPRemoteCommandCenter` play/pause/toggle/seek handlers and forwards them to
///     `background.js`'s `remotePause()` / `remotePlay()` / `remoteToggle()` / `remoteSeek(t)`,
///     which mark an explicit user pause so the background transition logic never overrides it.
///
/// While the native handoff is active its own handlers own the commands; this controller
/// declines (and does not evaluate JS / publish Now Playing) so the two never fight.
@MainActor
final class WebFallbackRemoteControl {
    private static let pauseJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remotePause && window.__onlyuBg.remotePause());}catch(e){return false;}})()"
    private static let playJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remotePlay && window.__onlyuBg.remotePlay());}catch(e){return false;}})()"
    private static let toggleJS = "(function(){try{return !!(window.__onlyuBg && window.__onlyuBg.remoteToggle && window.__onlyuBg.remoteToggle());}catch(e){return false;}})()"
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
      return JSON.stringify({title:String(title),artist:String(artist),duration:duration,elapsed:elapsed,playing:playing,rate:rate});
    }catch(e){return '';}})()
    """

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private let nativeHandoff: NativeAudioHandoff

    private var remoteCommandTokens: [(MPRemoteCommand, Any)] = []
    private var refreshTask: Task<Void, Never>?
    private var active = false
    private var nowPlayingPublished = false
    private var nowPlayingLoggedKey: String?
    private var lastExclusiveOK: Bool?

    init(
        webViewProvider: @escaping () -> WKWebView?,
        diagnostics: DiagnosticsStore,
        nativeHandoff: NativeAudioHandoff
    ) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        self.nativeHandoff = nativeHandoff
    }

    var isActive: Bool { active }

    /// Called when the app leaves the foreground with web playback in control (or as a
    /// fallback that will take over if the native handoff aborts).
    func install() {
        guard !active else { return }
        active = true
        installTargets()
        // Build 39: the mixable session cannot receive lock-screen remote commands. Upgrade
        // to the non-mixable exclusive category so Onlyu owns Now Playing for the web video.
        let exclusiveOK = PlaybackAudioSession.activateExclusive()
        lastExclusiveOK = exclusiveOK
        log("remote-control: installed (web fallback) exclusive=\(exclusiveOK ? 1 : 0) " +
            "session=\(PlaybackAudioSession.statusText())",
            level: exclusiveOK ? "info" : "warn")
        startRefresh()
        Task { [weak self] in await self?.publishNowPlayingNow() }
    }

    /// Called on returning to the foreground: drop our targets, clear Now Playing and stop
    /// refreshing. Restoring the foreground session is done by BackgroundPlaybackKeeper.
    func uninstall() {
        guard active else { return }
        active = false
        refreshTask?.cancel()
        refreshTask = nil
        removeTargets()
        clearNowPlaying()
        log("remote-control: removed")
    }

    private func startRefresh() {
        refreshTask?.cancel()
        refreshTask = Task { @MainActor [weak self] in
            while !Task.isCancelled {
                do { try await Task.sleep(for: .milliseconds(500)) } catch { return }
                guard let self, !Task.isCancelled, self.active else { return }
                // WKWebView can wipe remote-command targets when its media state changes;
                // remove only our own stored tokens and re-add them.
                self.refreshTargets()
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

    private func refreshTargets() {
        guard active else { return }
        removeTargets()
        installTargets()
    }

    private func installTargets() {
        guard remoteCommandTokens.isEmpty else { return }
        UIApplication.shared.beginReceivingRemoteControlEvents()
        let center = MPRemoteCommandCenter.shared()
        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.changePlaybackPositionCommand.isEnabled = true

        let playToken = center.playCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.handleRemotePlay() }
            return self == nil ? .commandFailed : .success
        }
        let pauseToken = center.pauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.handleRemotePause() }
            return self == nil ? .commandFailed : .success
        }
        let toggleToken = center.togglePlayPauseCommand.addTarget { [weak self] _ in
            Task { @MainActor in self?.handleRemoteToggle() }
            return self == nil ? .commandFailed : .success
        }
        let seekToken = center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let seek = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            let position = seek.positionTime
            Task { @MainActor in self?.handleRemoteSeek(to: position) }
            return self == nil ? .commandFailed : .success
        }
        remoteCommandTokens = [
            (center.playCommand, playToken),
            (center.pauseCommand, pauseToken),
            (center.togglePlayPauseCommand, toggleToken),
            (center.changePlaybackPositionCommand, seekToken)
        ]
    }

    private func removeTargets() {
        for (command, token) in remoteCommandTokens {
            command.removeTarget(token)
        }
        remoteCommandTokens.removeAll()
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
                playing: playing
            )
        } catch {
            return nil
        }
    }

    private func publishNowPlayingNow() async {
        guard active, !nativeOwnsPlayback else { return }
        guard let snap = await queryNowPlaying() else { return }
        guard active, !nativeOwnsPlayback else { return }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: snap.title.isEmpty ? "Onlyu" : snap.title,
            MPMediaItemPropertyPlaybackDuration: snap.duration,
            MPNowPlayingInfoPropertyElapsedPlaybackTime: snap.elapsed,
            MPNowPlayingInfoPropertyPlaybackRate: snap.playing ? snap.rate : 0,
            MPNowPlayingInfoPropertyDefaultPlaybackRate: snap.rate
        ]
        if !snap.artist.isEmpty {
            info[MPMediaItemPropertyArtist] = snap.artist
        }
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = info
        center.playbackState = snap.playing ? .playing : .paused
        nowPlayingPublished = true

        let key = "\(snap.playing ? 1 : 0)|\(snap.title)|\(String(format: "%.2f", snap.rate))"
        if nowPlayingLoggedKey != key {
            nowPlayingLoggedKey = key
            log("now playing: published title=\"\(String(snap.title.prefix(48)))\" " +
                "artist=\"\(String(snap.artist.prefix(32)))\" state=\(snap.playing ? "playing" : "paused") " +
                "duration=\(String(format: "%.1f", snap.duration)) elapsed=\(String(format: "%.2f", snap.elapsed)) " +
                "rate=\(String(format: "%.2f", snap.rate)) session=\(PlaybackAudioSession.statusText())")
        }
    }

    private func clearNowPlaying() {
        guard nowPlayingPublished else { return }
        if nativeOwnsPlayback {
            nowPlayingPublished = false
            nowPlayingLoggedKey = nil
            return
        }
        let center = MPNowPlayingInfoCenter.default()
        center.nowPlayingInfo = nil
        center.playbackState = .stopped
        nowPlayingPublished = false
        nowPlayingLoggedKey = nil
        log("now playing: cleared (web fallback)")
    }

    // MARK: Remote command handlers

    private func handleRemotePlay() {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: play ignored (native handoff active)")
            return
        }
        evaluateRemote(Self.playJS, label: "play")
    }

    private func handleRemotePause() {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: pause ignored (native handoff active)")
            return
        }
        evaluateRemote(Self.pauseJS, label: "pause")
    }

    private func handleRemoteToggle() {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: toggle ignored (native handoff active)")
            return
        }
        evaluateRemote(Self.toggleJS, label: "toggle")
    }

    private func handleRemoteSeek(to position: Double) {
        guard active else { return }
        if nativeOwnsPlayback {
            log("remote-control: seek ignored (native handoff active)")
            return
        }
        let t = position.isFinite ? max(0, position) : 0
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
