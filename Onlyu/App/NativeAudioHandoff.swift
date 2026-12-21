import AVFoundation
import Foundation
import UIKit
import WebKit

/// FEASIBILITY SPIKE: native AVPlayer audio handoff.
///
/// Page side (`native-audio.js`) extracts a direct YouTube audio stream URL from the player
/// response and sends playback state. This controller keeps a muted AVPlayer on that URL in
/// sync with the web video in the foreground. On `willResignActive` it unmutes the already
/// playing player so audio continues natively under lock / app switch; on return it mutes the
/// player and asks the page to seek and resume the web video at the native clock.
///
/// Any failure stops the native player and calls `__onlyuNativeAudio.setPrepared(false)` so
/// the old web background behavior remains in control. No auto-advance, background seeking or
/// live-stream handling in this spike.
@MainActor
final class NativeAudioHandoff {
    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore

    private var player: AVPlayer?
    private var item: AVPlayerItem?
    private var statusObservation: NSKeyValueObservation?
    private var playerStatusObservation: NSKeyValueObservation?
    private var endObserver: NSObjectProtocol?
    private var failObserver: NSObjectProtocol?
    private var errorLogObserver: NSObjectProtocol?
    private var accessLogObserver: NSObjectProtocol?
    private var pendingCandidates: [PendingCandidate] = []
    private var pendingVideoId: String?
    private var readinessTask: Task<Void, Never>?

    private struct PendingCandidate {
        let videoId: String
        let url: URL
        let message: NativeAudioMessage
        let useHeaders: Bool
        let label: String
    }

    private var videoId: String?
    private var prepared = false
    private var inHandoff = false
    private var lastWebPlaying = false
    private var lastWebEnded = false
    private var lastWebTime: Double = 0
    private var lastWebRate: Double = 1
    private var lastSyncLogAt: TimeInterval = 0
    private var lastSeekAt: TimeInterval = 0
    private var altTask: Task<Void, Never>?
    private var altVideoId: String?
    private let startedAt = Date()

    private lazy var altSession: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config)
    }()

    init(webViewProvider: @escaping () -> WKWebView?, diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
    }

    var isPrepared: Bool { prepared }

    // MARK: Page messages

    func handle(_ message: NativeAudioMessage) {
        switch message.action {
        case "candidate":
            cancelAltRequest()
            clearPendingCandidates()
            guard let videoId = message.videoId, !videoId.isEmpty,
                  let urlString = message.url, let url = URL(string: urlString) else {
                log("candidate missing videoId/url", level: "warn")
                return
            }
            prepare(videoId: videoId, url: url, message: message)
        case "altRequest":
            requestAlternatePlayer(videoId: message.videoId ?? "", info: message)
        case "sync":
            guard let incomingId = message.videoId, incomingId == videoId else { return }
            lastWebTime = message.time ?? lastWebTime
            lastWebRate = max(0.25, min(4, message.rate ?? lastWebRate))
            lastWebPlaying = message.playing ?? false
            lastWebEnded = message.ended ?? false
            if !inHandoff { applySync() }
        default:
            break
        }
    }

    // MARK: Player preparation

    private func prepare(videoId: String, url: URL, message: NativeAudioMessage, useHeaders: Bool = true) {
        if player != nil {
            stopPlayer(reason: "replaced")
        }
        readinessTask?.cancel()
        readinessTask = nil
        self.videoId = videoId
        log("candidate video=\(videoId) itag=\(message.itag ?? 0) mime=\(message.mimeType ?? "-") " +
            "bitrate=\(message.bitrate ?? 0) host=\(url.host ?? "-") n=\(message.hasN == true ? 1 : 0) " +
            "headers=\(useHeaders ? 1 : 0)")

        let userAgent = (message.userAgent?.isEmpty == false)
            ? message.userAgent!
            : "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1"
        // Private AVFoundation key, guarded as a dictionary option (personal-use app).
        let headers: [String: String] = [
            "User-Agent": userAgent,
            "Referer": "https://www.youtube.com/",
            "Origin": "https://www.youtube.com"
        ]
        let asset: AVURLAsset
        if useHeaders {
            asset = AVURLAsset(url: url, options: ["AVURLAssetHTTPHeaderFieldsKey": headers])
        } else {
            asset = AVURLAsset(url: url)
        }
        let item = AVPlayerItem(asset: asset)
        let player = AVPlayer(playerItem: item)
        player.isMuted = true
        player.automaticallyWaitsToMinimizeStalling = true
        player.allowsExternalPlayback = false
        player.actionAtItemEnd = .pause
        self.item = item
        self.player = player

        statusObservation = item.observe(\.status, options: [.initial, .new]) { [weak self] observed, _ in
            let statusRaw = observed.status.rawValue
            let errorDesc = observed.error.map { Self.describeError($0) }
            Task { @MainActor [weak self] in
                self?.itemStatusChanged(statusRaw: statusRaw, errorDesc: errorDesc)
            }
        }
        playerStatusObservation = player.observe(\.status, options: [.initial, .new]) { [weak self] observed, _ in
            let statusRaw = observed.status.rawValue
            let errorDesc = observed.error.map { Self.describeError($0) }
            Task { @MainActor [weak self] in
                self?.playerStatusChanged(statusRaw: statusRaw, errorDesc: errorDesc)
            }
        }
        endObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemDidPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.itemEnded() }
        }
        failObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemFailedToPlayToEndTime,
            object: item,
            queue: .main
        ) { [weak self] note in
            let text = (note.userInfo?[AVPlayerItemFailedToPlayToEndTimeErrorKey] as? Error)
                .map { Self.describeError($0) } ?? "unknown"
            Task { @MainActor [weak self] in self?.playerFailed("play-to-end: \(text)") }
        }
        errorLogObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemNewErrorLogEntry,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.logItemLogs(prefix: "errorLog-entry", itemOverride: nil) }
        }
        accessLogObserver = NotificationCenter.default.addObserver(
            forName: .AVPlayerItemNewAccessLogEntry,
            object: item,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in self?.logAccessLog(prefix: "accessLog-entry", itemOverride: nil) }
        }
        log("player created muted status snapshot \(statusSnapshot(item))")
        scheduleReadinessCheck(item: item, delay: 2.0, label: "timeout+2s")
    }

    private func itemStatusChanged(statusRaw: Int, errorDesc: String?) {
        guard let item, item === self.item else { return }
        guard let status = AVPlayerItem.Status(rawValue: statusRaw) else { return }
        log("item status=\(itemStatusName(status))")
        switch status {
        case .readyToPlay:
            markPrepared(item)
        case .failed:
            let ownError = item.error.map { Self.describeError($0) }
            playerFailed("item \(errorDesc ?? ownError ?? "unknown error")")
        default:
            break
        }
    }

    private func playerStatusChanged(statusRaw: Int, errorDesc: String?) {
        guard let player, player === self.player else { return }
        guard let status = AVPlayer.Status(rawValue: statusRaw) else { return }
        log("player status=\(playerStatusName(status))")
        if status == .failed {
            playerFailed("player status failed \(errorDesc ?? player.error.map { Self.describeError($0) } ?? "unknown error")")
        } else if status == .readyToPlay, let item {
            if item.status == .readyToPlay {
                markPrepared(item)
            } else {
                log("player ready but item status=\(itemStatusName(item.status)) (\(statusSnapshot(item)))")
                // Do NOT start muted playback here: an AVPlayer play kick in the foreground
                // interfered with WebKit's audio and paused the watch video. Just re-check.
                scheduleReadinessCheck(item: item, delay: 0.8, label: "after-ready")
            }
        }
    }

    private func markPrepared(_ item: AVPlayerItem) {
        guard !prepared, self.item === item, item.status == .readyToPlay else { return }
        readinessTask?.cancel()
        readinessTask = nil
        prepared = true
        let duration = item.duration.seconds
        setPagePrepared(true)
        log("prepared duration=\(fmt(duration)) playerT=\(fmt(player?.currentTime().seconds ?? 0))")
        applySync()
    }

    private func scheduleReadinessCheck(item: AVPlayerItem, delay: Double, label: String) {
        readinessTask?.cancel()
        readinessTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            await MainActor.run { [weak self] in
                self?.readinessCheck(item: item, label: label)
            }
        }
    }

    private func readinessCheck(item: AVPlayerItem, label: String) {
        guard self.item === item, player != nil, !prepared else { return }
        log("readiness \(label) \(statusSnapshot(item))")
        if item.status == .readyToPlay {
            markPrepared(item)
            return
        }
        if item.status == .failed {
            playerFailed("item failed at readiness \(label)")
            return
        }
        if label == "timeout+2s" {
            log("not prepared after readiness checks (\(statusSnapshot(item)))", level: "warn")
        } else {
            scheduleReadinessCheck(item: item, delay: 1.2, label: "timeout+2s")
        }
    }

    private func statusSnapshot(_ item: AVPlayerItem) -> String {
        let ranges = item.loadedTimeRanges.map { value -> String in
            let range = value.timeRangeValue
            return "\(fmt(range.start.seconds))+\(fmt(range.duration.seconds))"
        }.joined(separator: ",")
        let tcs: String
        switch player?.timeControlStatus ?? .paused {
        case .playing: tcs = "playing"
        case .waitingToPlayAtSpecifiedRate: tcs = "waiting"
        case .paused: tcs = "paused"
        @unknown default: tcs = "?"
        }
        let waiting = player?.reasonForWaitingToPlay?.rawValue ?? "-"
        let itemStatus = itemStatusName(item.status)
        let playerStatus = playerStatusName(player?.status ?? .unknown)
        let keepUp = item.isPlaybackLikelyToKeepUp ? 1 : 0
        let duration = fmt(item.duration.seconds)
        let playerTime = fmt(player?.currentTime().seconds ?? 0)
        let rate = fmt(Double(player?.rate ?? 0))
        return "item=\(itemStatus) player=\(playerStatus) tcs=\(tcs) wait=\(waiting) " +
            "keepUp=\(keepUp) dur=\(duration) loaded=[\(ranges)] playerT=\(playerTime) rate=\(rate)"
    }

    private func itemStatusName(_ status: AVPlayerItem.Status) -> String {
        switch status {
        case .unknown: return "unknown"
        case .readyToPlay: return "ready"
        case .failed: return "failed"
        @unknown default: return "?"
        }
    }

    private func playerStatusName(_ status: AVPlayer.Status) -> String {
        switch status {
        case .unknown: return "unknown"
        case .readyToPlay: return "ready"
        case .failed: return "failed"
        @unknown default: return "?"
        }
    }

    private func playerFailed(_ detail: String) {
        let hadPlayer = player != nil
        guard hadPlayer else { return }
        let wasPrepared = prepared
        let failedItem = item
        let failedPlayer = player
        prepared = false
        log("FAILED \(detail)", level: "error")
        if let asset = item?.asset as? AVURLAsset {
            log("FAILED urlHost=\(asset.url.host ?? "-")", level: "error")
        }
        if let playerError = failedPlayer?.error {
            log("FAILED player.error=\(Self.describeError(playerError))", level: "error")
        }
        if let itemError = failedItem?.error {
            log("FAILED item.error=\(Self.describeError(itemError))", level: "error")
        }
        logItemLogs(prefix: "FAILED errorLog", itemOverride: failedItem)
        logAccessLog(prefix: "FAILED accessLog", itemOverride: failedItem)
        // The error log can be populated shortly after the status flips to failed.
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: 350_000_000)
            await MainActor.run { [weak self] in
                self?.logItemLogs(prefix: "FAILED errorLog+350ms", itemOverride: failedItem)
            }
        }
        let pending = pendingCandidates
        let next = pendingCandidates.first
        if let next {
            pendingCandidates.removeFirst()
            log("FAILED retrying next candidate \(next.label) " +
                "itag=\(next.message.itag ?? 0) headers=\(next.useHeaders ? 1 : 0) remaining=\(pending.count - 1)",
                level: "warn")
            stopPlayer(reason: nil)
            prepare(videoId: next.videoId, url: next.url, message: next.message, useHeaders: next.useHeaders)
        } else {
            if pendingVideoId != nil {
                log("alt: all candidates failed for video=\(videoId ?? "-")", level: "warn")
                pendingVideoId = nil
            }
            stopPlayer(reason: wasPrepared ? detail : nil)
        }
    }

    private func logItemLogs(prefix: String, itemOverride: AVPlayerItem?) {
        guard let item = itemOverride ?? self.item else { return }
        let events = item.errorLog()?.events ?? []
        if events.isEmpty {
            log("\(prefix): none")
            return
        }
        for (index, event) in events.enumerated() {
            log("\(prefix)[\(index)] status=\(event.errorStatusCode) domain=\(event.errorDomain) " +
                "comment=\(event.errorComment ?? "-") uriHost=\(URL(string: event.uri ?? "")?.host ?? "-") " +
                "server=\(event.serverAddress ?? "-") session=\(event.playbackSessionID ?? "-") " +
                "date=\(event.date?.description ?? "-")")
        }
    }

    private func logAccessLog(prefix: String, itemOverride: AVPlayerItem?) {
        guard let item = itemOverride ?? self.item else { return }
        let events = item.accessLog()?.events ?? []
        if events.isEmpty {
            log("\(prefix): none")
            return
        }
        for (index, event) in events.enumerated() {
            log("\(prefix)[\(index)] uriHost=\(URL(string: event.uri ?? "")?.host ?? "-") " +
                "bytes=\(event.numberOfBytesTransferred) stalls=\(event.numberOfStalls) " +
                "start=\(fmt(event.playbackStartOffset)) watched=\(fmt(event.durationWatched)) " +
                "indicated=\(fmt(event.indicatedBitrate)) observed=\(fmt(event.observedBitrate)) " +
                "dropped=\(event.numberOfDroppedVideoFrames)")
        }
    }

    private static func describeError(_ error: Error) -> String {
        let ns = error as NSError
        var parts = ["\(ns.domain)#\(ns.code) \"\(ns.localizedDescription)\""]
        if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError {
            var depth = 0
            var current: NSError? = underlying
            while let err = current, depth < 3 {
                parts.append("underlying[\(depth)]=\(err.domain)#\(err.code) \"\(err.localizedDescription)\"")
                current = err.userInfo[NSUnderlyingErrorKey] as? NSError
                depth += 1
            }
        }
        let interesting = ns.userInfo.filter { key, _ in
            key != NSUnderlyingErrorKey && key != NSLocalizedDescriptionKey
        }
        if !interesting.isEmpty {
            let joined = interesting.keys.sorted().map { key in
                "\(key)=\(interesting[key] ?? "")"
            }.joined(separator: ", ")
            parts.append("userInfo={\(joined)}")
        }
        return parts.joined(separator: " ")
    }

    private func clearPendingCandidates() {
        pendingCandidates.removeAll()
        pendingVideoId = nil
    }

    private func stopPlayer(reason: String?) {
        readinessTask?.cancel()
        readinessTask = nil
        statusObservation?.invalidate()
        statusObservation = nil
        playerStatusObservation?.invalidate()
        playerStatusObservation = nil
        if let endObserver { NotificationCenter.default.removeObserver(endObserver) }
        if let failObserver { NotificationCenter.default.removeObserver(failObserver) }
        if let errorLogObserver { NotificationCenter.default.removeObserver(errorLogObserver) }
        if let accessLogObserver { NotificationCenter.default.removeObserver(accessLogObserver) }
        endObserver = nil
        failObserver = nil
        errorLogObserver = nil
        accessLogObserver = nil
        player?.pause()
        player?.isMuted = true
        player = nil
        item = nil
        if prepared {
            prepared = false
            setPagePrepared(false, reason: reason ?? "stopped")
        }
        inHandoff = false
    }

    /// Stops the spike player and tells the page it is not prepared (called when the watch
    /// web view is dismissed).
    func stop() {
        cancelAltRequest()
        clearPendingCandidates()
        stopPlayer(reason: "watch-closed")
        videoId = nil
        lastWebPlaying = false
        lastWebEnded = false
    }

    private func cancelAltRequest() {
        altTask?.cancel()
        altTask = nil
        altVideoId = nil
    }

    // MARK: Foreground sync (web is master, native player is muted)

    private func applySync() {
        guard prepared, !inHandoff, let player, let item, item.status == .readyToPlay else { return }
        player.isMuted = true
        if lastWebEnded || !lastWebPlaying {
            if player.rate != 0 { player.pause() }
        } else {
            let now = Date()
            let playerTime = player.currentTime().seconds
            let drift = playerTime - lastWebTime
            if playerTime.isFinite, lastWebTime.isFinite, abs(drift) > 0.5,
               now.timeIntervalSince1970 - lastSeekAt > 1.0 {
                lastSeekAt = now.timeIntervalSince1970
                player.seek(
                    to: CMTime(seconds: max(0, lastWebTime), preferredTimescale: 600),
                    toleranceBefore: .zero,
                    toleranceAfter: .zero
                )
                log("sync seek webT=\(fmt(lastWebTime)) playerT=\(fmt(playerTime)) delta=\(msText(drift))")
            }
            let rate = Float(lastWebRate)
            let playerTimeAfterSeek = player.currentTime().seconds
            if player.rate == 0 || abs(player.rate - rate) > 0.01 {
                player.playImmediately(atRate: rate)
            }
            if now.timeIntervalSince1970 - lastSyncLogAt >= 3 {
                lastSyncLogAt = now.timeIntervalSince1970
                log("sync webT=\(fmt(lastWebTime)) playerT=\(fmt(playerTimeAfterSeek)) " +
                    "delta=\(msText(playerTimeAfterSeek - lastWebTime)) rate=\(rate)")
            }
        }
    }

    private func itemEnded() {
        guard let player else { return }
        prepared = false
        if inHandoff {
            log("ended during handoff playerT=\(fmt(player.currentTime().seconds)) (no auto-advance in spike)")
        } else {
            log("ended playerT=\(fmt(player.currentTime().seconds))")
        }
        player.pause()
        setPagePrepared(false, reason: "ended")
    }

    // MARK: Lifecycle handoff (called synchronously by BackgroundPlaybackKeeper)

    /// Called on willResignActive, before the async JS leaveForeground evaluation. The player
    /// is already playing muted in sync, so unmuting here should be gapless.
    func willResignActive() {
        guard prepared, let player, let item, item.status == .readyToPlay else {
            log("leave: native player not prepared")
            return
        }
        inHandoff = true
        let playerTime = player.currentTime().seconds
        if lastWebPlaying && !lastWebEnded {
            player.isMuted = false
            if player.rate == 0 {
                player.playImmediately(atRate: Float(lastWebRate))
            }
            log("handoff LEAVE unmuted playerT=\(fmt(playerTime)) webT=\(fmt(lastWebTime)) " +
                "delta=\(msText(playerTime - lastWebTime)) rate=\(player.rate)")
        } else {
            if player.rate != 0 { player.pause() }
            log("handoff LEAVE webPaused; native stays muted paused=\(player.rate == 0)")
        }
    }

    /// Called synchronously on didBecomeActive before the web page is told to return.
    func didBecomeActive() {
        guard prepared, let player else {
            inHandoff = false
            return
        }
        let wasHandoff = inHandoff
        let playerTime = player.currentTime().seconds
        player.isMuted = true
        if player.rate != 0 { player.pause() }
        inHandoff = false
        if wasHandoff {
            let playing = lastWebPlaying && !lastWebEnded
            log("handoff ENTER playerT=\(fmt(playerTime)) webWasPlaying=\(playing ? 1 : 0) " +
                "webT=\(fmt(lastWebTime))")
            let time = playerTime.isFinite ? playerTime : lastWebTime
            let payload = "{\"time\":\(time),\"playing\":\(playing ? "true" : "false"),\"rate\":\(lastWebRate)}"
            evaluate("(function(){try{var a=window.__onlyuNativeAudio;" +
                "if(a&&a.handoffReturn)a.handoffReturn(\(payload));}catch(e){}})()")
        } else {
            log("active: not in handoff")
        }
    }

    func resumeAfterInterruption() {
        guard prepared, let player, let item, item.status == .readyToPlay else { return }
        guard inHandoff, lastWebPlaying, !lastWebEnded else { return }
        player.isMuted = false
        player.playImmediately(atRate: Float(lastWebRate))
        log("interruption: resumed native playerT=\(fmt(player.currentTime().seconds))")
    }

    // MARK: Alternate InnerTube client URL extraction

    private struct AltClient {
        let name: String
        let version: String
        let clientId: String
        let apiKey: String
        let userAgent: String
        let extra: [String: Any]

        func context(hl: String?, gl: String?, visitorData: String?) -> [String: Any] {
            var client: [String: Any] = [
                "clientName": name,
                "clientVersion": version,
                "userAgent": userAgent
            ]
            for (key, value) in extra { client[key] = value }
            if let hl, !hl.isEmpty { client["hl"] = hl }
            if let gl, !gl.isEmpty { client["gl"] = gl }
            if let visitorData, !visitorData.isEmpty { client["visitorData"] = visitorData }
            return client
        }
    }

    private struct AltFormat {
        let itag: Int
        let mimeType: String
        let bitrate: Int
        let url: String
        let signatureCipher: String
        let hasN: Bool
        let isAudioOnly: Bool
        let isMuxedAudio: Bool

        var hasDirectURL: Bool { !url.isEmpty && signatureCipher.isEmpty }
    }

    private let altClients: [AltClient] = [
        AltClient(
            name: "IOS_PRODUCER",
            version: "0.147.945",
            clientId: "92",
            apiKey: "",
            userAgent: "com.google.ios.youtubeproducer/0.147.945 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
            extra: [
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.2.22D82"
            ]
        ),
        AltClient(
            name: "ANDROID_VR",
            version: "1.65.10",
            clientId: "28",
            apiKey: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
            userAgent: "com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip",
            extra: [
                "deviceMake": "Oculus",
                "deviceModel": "Quest 3",
                "androidSdkVersion": 32,
                "osName": "Android",
                "osVersion": "12L"
            ]
        ),
        AltClient(
            name: "VISIONOS",
            version: "1.02",
            clientId: "101",
            apiKey: "",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15",
            extra: [
                "deviceMake": "Apple",
                "deviceModel": "RealityDevice17,1",
                "osName": "visionOS",
                "osVersion": "26.5.23O471"
            ]
        ),
        AltClient(
            name: "ANDROID",
            version: "21.26.364",
            clientId: "3",
            apiKey: "AIzaSyA8eiZmM1FaDVjRy-df2KTyQ_vz_yYM39w",
            userAgent: "com.google.android.youtube/21.26.364 (Linux; U; Android 11) gzip",
            extra: ["androidSdkVersion": 30, "osName": "Android", "osVersion": "11"]
        ),
        AltClient(
            name: "IOS",
            version: "21.26.4",
            clientId: "5",
            apiKey: "AIzaSyB-63vPrdThhKuerbB2N_l7Kwwcxj6yUAc",
            userAgent: "com.google.ios.youtube/21.26.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)",
            extra: [
                "deviceMake": "Apple",
                "deviceModel": "iPhone16,2",
                "osName": "iPhone",
                "osVersion": "18.3.2.22D82"
            ]
        ),
        AltClient(
            name: "WEB_EMBEDDED_PLAYER",
            version: "2.20260708.00.00",
            clientId: "56",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/15.5 Safari/605.1.15",
            extra: [:]
        ),
        AltClient(
            name: "TVHTML5",
            version: "7.20260707.07.00",
            clientId: "7",
            apiKey: "AIzaSyAO_FJ2SlqU8Q4STEHLGCilw_Y9_11qcW8",
            userAgent: "Mozilla/5.0 (ChromiumStylePlatform) Cobalt/25.lts.30.1034943-gold (unlike Gecko), Unknown_TV_Unknown_0/Unknown (Unknown, Unknown)",
            extra: [:]
        )
    ]

    private func requestAlternatePlayer(videoId: String, info: NativeAudioMessage) {
        guard !videoId.isEmpty else { return }
        if altVideoId == videoId, let altTask, !altTask.isCancelled {
            log("alt request already running for video=\(videoId)")
            return
        }
        cancelAltRequest()
        altVideoId = videoId
        log("alt request video=\(videoId) pageKey=\(info.apiKey?.isEmpty == false ? 1 : 0) " +
            "visitor=\(info.visitorData?.isEmpty == false ? 1 : 0) clients=\(altClients.map(\.name).joined(separator: ","))")
        altTask = Task { [weak self] in
            await self?.runAltClients(videoId: videoId, info: info)
        }
    }

    private func runAltClients(videoId: String, info: NativeAudioMessage) async {
        let cookieHeader = await youtubeCookieHeader()
        let keysFromPage = info.apiKey?.isEmpty == false ? info.apiKey! : nil
        for client in altClients {
            if Task.isCancelled { return }
            var keys: [String] = []
            if !client.apiKey.isEmpty { keys.append(client.apiKey) }
            if let keysFromPage, !keys.contains(keysFromPage) { keys.append(keysFromPage) }

            var payload: Data?
            var httpStatus = 0
            for key in keys {
                do {
                    let result = try await postAltPlayer(client: client, key: key, videoId: videoId, info: info, cookieHeader: cookieHeader)
                    httpStatus = result.0
                    payload = result.1
                    if httpStatus == 200 { break }
                    log("alt client=\(client.name) http=\(httpStatus) (key\(key == client.apiKey ? "=client" : "=page"), trying next)", level: "warn")
                } catch {
                    log("alt client=\(client.name) error=\(error.localizedDescription)", level: "warn")
                    payload = nil
                    break
                }
            }
            guard let payload, httpStatus == 200 else { continue }
            guard let json = (try? JSONSerialization.jsonObject(with: payload)) as? [String: Any] else {
                log("alt client=\(client.name) http=200 but JSON parse failed", level: "warn")
                continue
            }

            let playability = json["playabilityStatus"] as? [String: Any]
            let status = String(playability?["status"] as? String ?? "?")
            let reason = String((playability?["reason"] as? String ?? "")).prefix(140)
            let streaming = json["streamingData"] as? [String: Any]
            let hasServerAbr = streaming?["serverAbrStreamingUrl"] != nil
            let extracted = extractAltFormats(streaming)
            log("alt client=\(client.name) status=\(status) serverAbr=\(hasServerAbr ? 1 : 0) " +
                "audio=\(extracted.audio.count) muxed=\(extracted.muxed.count) " +
                "audioSummary=[\(altFormatSummary(extracted.audio))] " +
                "muxedSummary=[\(altFormatSummary(extracted.muxed))]" +
                (status == "OK" ? "" : " reason=\(reason)"))
            guard status == "OK" else { continue }

            let ordered = orderedAltFormats(audio: extracted.audio, muxed: extracted.muxed)
            guard !ordered.isEmpty else {
                log("alt client=\(client.name) no direct playable audio/muxed format", level: "warn")
                continue
            }
            let details = json["videoDetails"] as? [String: Any] ?? [:]
            let duration = doubleValue(details["lengthSeconds"])
            let title = String(details["title"] as? String ?? "")
            let headers: [String: String] = [
                "User-Agent": client.userAgent,
                "Referer": "https://www.youtube.com/",
                "Origin": "https://www.youtube.com"
            ]
            var clientCandidates: [PendingCandidate] = []
            for (format, kind) in ordered {
                if Task.isCancelled { return }
                guard let mediaURL = URL(string: format.url) else { continue }
                let headerProbe = await probeMedia(
                    url: mediaURL, headers: headers, client: client.name, itag: format.itag, mode: "headers"
                )
                let plainProbe = await probeMedia(
                    url: mediaURL, headers: nil, client: client.name, itag: format.itag, mode: "plain"
                )
                if !headerProbe { continue }
                log("alt WIN client=\(client.name) video=\(videoId) kind=\(kind) itag=\(format.itag) " +
                    "mime=\(shortMime(format.mimeType)) bitrate=\(format.bitrate) n=\(format.hasN ? 1 : 0) " +
                    "urlHost=\(mediaURL.host ?? "-") headersProbe=1 plainProbe=\(plainProbe ? 1 : 0)")
                let candidate = NativeAudioMessage(dictionary: [
                    "action": "candidate",
                    "videoId": videoId,
                    "url": format.url,
                    "mimeType": format.mimeType,
                    "itag": format.itag,
                    "bitrate": format.bitrate,
                    "duration": duration,
                    "title": title,
                    "userAgent": client.userAgent,
                    "hasN": format.hasN
                ])
                clientCandidates.append(PendingCandidate(
                    videoId: videoId, url: mediaURL, message: candidate, useHeaders: true,
                    label: "\(client.name):\(kind):\(format.itag):headers"
                ))
                if plainProbe {
                    clientCandidates.append(PendingCandidate(
                        videoId: videoId, url: mediaURL, message: candidate, useHeaders: false,
                        label: "\(client.name):\(kind):\(format.itag):plain"
                    ))
                }
            }
            guard let first = clientCandidates.first else {
                log("alt client=\(client.name) all \(ordered.count) direct formats failed probe", level: "warn")
                continue
            }
            pendingCandidates = Array(clientCandidates.dropFirst())
            pendingVideoId = videoId
            prepare(videoId: first.videoId, url: first.url, message: first.message, useHeaders: first.useHeaders)
            return
        }
        if !Task.isCancelled {
            log("alt: no playable direct format for video=\(videoId)", level: "warn")
        }
    }

    private func probeMedia(
        url: URL,
        headers: [String: String]?,
        client: String,
        itag: Int,
        mode: String
    ) async -> Bool {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.cachePolicy = .reloadIgnoringLocalCacheData
        request.timeoutInterval = 10
        request.setValue("bytes=0-1023", forHTTPHeaderField: "Range")
        if let headers {
            for (key, value) in headers { request.setValue(value, forHTTPHeaderField: key) }
        }
        do {
            let (data, response) = try await altSession.data(for: request)
            let http = response as? HTTPURLResponse
            let status = http?.statusCode ?? 0
            let contentType = http?.value(forHTTPHeaderField: "Content-Type") ?? "-"
            let contentRange = http?.value(forHTTPHeaderField: "Content-Range") ?? "-"
            let ok = status == 200 || status == 206
            var detail = ""
            if !ok {
                let body = String(data: data.prefix(140), encoding: .utf8)?
                    .replacingOccurrences(of: "\n", with: " ") ?? ""
                detail = " body=\"\(body)\""
            }
            log("probe client=\(client) itag=\(itag) mode=\(mode) http=\(status) " +
                "contentType=\(String(contentType.prefix(40))) contentRange=\(String(contentRange.prefix(40))) " +
                "bytes=\(data.count)\(detail)", level: ok ? "info" : "warn")
            return ok
        } catch {
            log("probe client=\(client) itag=\(itag) mode=\(mode) error=\(error.localizedDescription)", level: "warn")
            return false
        }
    }

    private func postAltPlayer(
        client: AltClient,
        key: String,
        videoId: String,
        info: NativeAudioMessage,
        cookieHeader: String?
    ) async throws -> (Int, Data) {
        guard let url = URL(string: "https://www.youtube.com/youtubei/v1/player?key=\(key)&prettyPrint=false") else {
            throw URLError(.badURL)
        }
        let body: [String: Any] = [
            "context": ["client": client.context(hl: info.hl, gl: info.gl, visitorData: info.visitorData)],
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true
        ]
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: body)
        request.timeoutInterval = 10
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(client.userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue(client.clientId, forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(client.version, forHTTPHeaderField: "X-YouTube-Client-Version")
        request.setValue("https://www.youtube.com", forHTTPHeaderField: "Origin")
        request.setValue("https://www.youtube.com/", forHTTPHeaderField: "Referer")
        if let visitor = info.visitorData, !visitor.isEmpty {
            request.setValue(visitor, forHTTPHeaderField: "X-Goog-Visitor-Id")
        }
        if let cookieHeader, !cookieHeader.isEmpty {
            request.setValue(cookieHeader, forHTTPHeaderField: "Cookie")
        }
        let (data, response) = try await altSession.data(for: request)
        let status = (response as? HTTPURLResponse)?.statusCode ?? 0
        return (status, data)
    }

    private func youtubeCookieHeader() async -> String? {
        let cookies: [HTTPCookie] = await withCheckedContinuation { continuation in
            WKWebsiteDataStore.default().httpCookieStore.getAllCookies { all in
                continuation.resume(returning: all)
            }
        }
        let relevant = cookies.filter { $0.domain.contains("youtube.com") || $0.domain.contains("google.com") }
        return HTTPCookie.requestHeaderFields(with: relevant)["Cookie"]
    }

    private func extractAltFormats(_ streaming: [String: Any]?) -> (audio: [AltFormat], muxed: [AltFormat]) {
        var audio: [AltFormat] = []
        var muxed: [AltFormat] = []
        let adaptive = streaming?["adaptiveFormats"] as? [[String: Any]] ?? []
        let progressive = streaming?["formats"] as? [[String: Any]] ?? []
        for format in adaptive + progressive {
            let mime = String(format["mimeType"] as? String ?? "")
            let lower = mime.lowercased()
            let isAudioOnly = lower.hasPrefix("audio/")
            let isMuxedAudio = !isAudioOnly && lower.hasPrefix("video/") &&
                (lower.contains("mp4a") || lower.contains("opus") || lower.contains("vorbis"))
            if !isAudioOnly && !isMuxedAudio { continue }
            let url = String(format["url"] as? String ?? "")
            let cipher = String((format["signatureCipher"] as? String) ?? (format["cipher"] as? String) ?? "")
            let hasN = url.contains("?n=") || url.contains("&n=") || cipher.contains("n=")
            let parsed = AltFormat(
                itag: (format["itag"] as? NSNumber)?.intValue ?? 0,
                mimeType: mime,
                bitrate: (format["bitrate"] as? NSNumber)?.intValue ?? 0,
                url: url,
                signatureCipher: cipher,
                hasN: hasN,
                isAudioOnly: isAudioOnly,
                isMuxedAudio: isMuxedAudio
            )
            if isAudioOnly { audio.append(parsed) } else { muxed.append(parsed) }
        }
        return (audio, muxed)
    }

    /// Ordered fallback list: audio/mp4 (best <=160 kbps first), then audio/webm, then any other
    /// direct audio, then muxed MP4 (lowest bitrate first). Duplicate itags are collapsed.
    private func orderedAltFormats(audio: [AltFormat], muxed: [AltFormat]) -> [(format: AltFormat, kind: String)] {
        func sortedAudio(_ list: [AltFormat]) -> [AltFormat] {
            let efficient = list.filter { $0.bitrate > 0 && $0.bitrate <= 160000 }
                .sorted { $0.bitrate > $1.bitrate }
            let rest = list.filter { !($0.bitrate > 0 && $0.bitrate <= 160000) }
                .sorted { ($0.bitrate == 0 ? Int.max : $0.bitrate) > ($1.bitrate == 0 ? Int.max : $1.bitrate) }
            var seen: Set<Int> = []
            return (efficient + rest).filter { format in
                seen.insert(format.itag).inserted
            }
        }
        let directAudio = audio.filter(\.hasDirectURL)
        let mp4 = directAudio.filter { $0.mimeType.lowercased().hasPrefix("audio/mp4") }
        let webm = directAudio.filter { $0.mimeType.lowercased().hasPrefix("audio/webm") }
        let other = directAudio.filter {
            !$0.mimeType.lowercased().hasPrefix("audio/mp4") && !$0.mimeType.lowercased().hasPrefix("audio/webm")
        }
        var result: [(format: AltFormat, kind: String)] = []
        for format in sortedAudio(mp4) { result.append((format, "audio-mp4")) }
        for format in sortedAudio(webm) { result.append((format, "audio-webm")) }
        for format in sortedAudio(other) { result.append((format, "audio")) }
        var seenMuxed: Set<Int> = []
        let directMuxed = muxed.filter(\.hasDirectURL).sorted {
            ($0.bitrate == 0 ? Int.max : $0.bitrate) < ($1.bitrate == 0 ? Int.max : $1.bitrate)
        }.filter { seenMuxed.insert($0.itag).inserted }
        for format in directMuxed { result.append((format, "muxed")) }
        return result
    }

    private func altFormatSummary(_ formats: [AltFormat]) -> String {
        formats.prefix(5).map { format in
            "\(format.itag):\(shortMime(format.mimeType)):\(format.bitrate):url=\(format.url.isEmpty ? 0 : 1):" +
                "sig=\(format.signatureCipher.isEmpty ? 0 : 1):n=\(format.hasN ? 1 : 0)"
        }.joined(separator: ", ")
    }

    private func shortMime(_ mime: String) -> String {
        String(mime.split(separator: ";").first ?? "")
    }

    private func doubleValue(_ raw: Any?) -> Double {
        if let number = raw as? NSNumber { return number.doubleValue }
        if let text = raw as? String { return Double(text) ?? 0 }
        return 0
    }

    // MARK: JS evaluation / logging

    private func setPagePrepared(_ flag: Bool, reason: String? = nil) {
        let reasonJS = jsString(reason ?? "")
        evaluate("(function(){try{var a=window.__onlyuNativeAudio;" +
            "if(a&&a.setPrepared)a.setPrepared(\(flag ? "true" : "false"),\(reasonJS));}catch(e){}})()")
    }

    private func evaluate(_ script: String) {
        webViewProvider()?.evaluateJavaScript(script, completionHandler: nil)
    }

    private func jsString(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8) else { return "\"\"" }
        return String(array.dropFirst().dropLast())
    }

    private func fmt(_ value: Double) -> String {
        value.isFinite ? String(format: "%.2f", value) : "-"
    }

    private func msText(_ seconds: Double) -> String {
        seconds.isFinite ? "\(Int((seconds * 1000).rounded()))ms" : "-"
    }

    private func log(_ message: String, level: String = "info") {
        diagnostics.appendLog(script: "native-audio", level: level, message: String(message.prefix(480)))
        Log.log(script: "native-audio", level: level, message: message)
    }
}
