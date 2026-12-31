import Foundation

/// Asks YouTube for a video's HLS manifest: one cookie-free request per call, no retries, and an
/// entry in the request log each time. The stream address is never logged.
@MainActor
final class NativeStreamRequest {
    /// Message and level.
    var log: ((String, String) -> Void)?
    /// The page's own, once it has said so.
    var language: String?
    var region: String?
    private let diagnostics: DiagnosticsStore
    private let session: URLSession = {
        let config = URLSessionConfiguration.ephemeral
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.httpCookieStorage = nil
        config.httpShouldSetCookies = false
        config.urlCredentialStorage = nil
        config.urlCache = nil
        config.timeoutIntervalForRequest = 10
        config.timeoutIntervalForResource = 15
        return URLSession(configuration: config)
    }()

    init(diagnostics: DiagnosticsStore) {
        self.diagnostics = diagnostics
    }

    /// The first request then finds an open connection. This address answers with nothing.
    func warmUp() {
        guard let url = URL(string: "https://www.youtube.com/generate_204") else { return }
        var request = URLRequest(url: url)
        request.setValue(Self.userAgent, forHTTPHeaderField: "User-Agent")
        session.dataTask(with: request).resume()
    }

    private static let version = "0.147.945"
    private static let userAgent = "com.google.ios.youtubeproducer/\(version) (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)"

    /// The same request the phone test used: one `IOS_PRODUCER` call for an HLS manifest.
    func manifest(videoId: String, trigger: NativeRequestLog.Trigger) async throws -> URL {
        guard let url = URL(string: "https://www.youtube.com/youtubei/v1/player?prettyPrint=false") else {
            throw URLError(.badURL)
        }
        let version = Self.version
        let userAgent = Self.userAgent
        var client: [String: Any] = [
            "clientName": "IOS_PRODUCER",
            "clientVersion": version,
            "deviceMake": "Apple",
            "deviceModel": "iPhone16,2",
            "osName": "iPhone",
            "osVersion": "18.3.2.22D82",
            "userAgent": userAgent
        ]
        client["hl"] = language ?? "en"
        client["gl"] = region ?? "US"
        var request = URLRequest(url: url)
        request.httpMethod = "POST"
        request.httpBody = try JSONSerialization.data(withJSONObject: [
            "context": ["client": client],
            "videoId": videoId,
            "contentCheckOk": true,
            "racyCheckOk": true
        ] as [String: Any])
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue(userAgent, forHTTPHeaderField: "User-Agent")
        request.setValue("92", forHTTPHeaderField: "X-YouTube-Client-Name")
        request.setValue(version, forHTTPHeaderField: "X-YouTube-Client-Version")

        let metrics = RequestMetrics()
        let sentAt = Date()
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request, delegate: metrics)
        } catch {
            if !(error is CancellationError), (error as? URLError)?.code != .cancelled {
                let (entry, recent) = record(metrics, sentAt: sentAt, trigger: trigger, result: .error)
                log?("response \(videoId) failed \(entry.connection) trigger=\(trigger.rawValue) " +
                    "last10m=\(recent) result=error", "warn")
            }
            throw error
        }
        let answer = NativeStreamAnswer(data: data, http: (response as? HTTPURLResponse)?.statusCode ?? 0)
        let result = answer.outcome
        let stream = answer.stream
        let (entry, recent) = record(metrics, sentAt: sentAt, trigger: trigger, result: result,
                                     http: answer.http, status: answer.status == "?" ? nil : answer.status)
        var isPlayable = false
        if case .success = stream { isPlayable = true }
        log?("response \(videoId) http=\(answer.http) status=\(answer.status) hls=\(answer.manifest != nil ? 1 : 0) " +
            "live=\(answer.isLive ? 1 : 0) \(entry.connection) trigger=\(trigger.rawValue) last10m=\(recent) " +
            "result=\(result.rawValue) reason=\(answer.reason)", isPlayable ? "info" : "warn")
        return try stream.get()
    }

    /// Keeps the request in the log that survives relaunch. Also returns how many requests
    /// were made in the 10 minutes before this one.
    private func record(_ metrics: RequestMetrics, sentAt: Date, trigger: NativeRequestLog.Trigger,
                        result: NativeRequestLog.Outcome, http: Int? = nil,
                        status: String? = nil) -> (NativeRequestLog.Entry, Int) {
        let connection = metrics.connection
        let address = NativeRequestLog.address(connection?.localAddress)
        let network = diagnostics.network.state
        let entry = NativeRequestLog.Entry(
            date: sentAt, trigger: trigger,
            network: connection?.isCellular == true ? "cellular" : network.kind,
            ip: address.ip, tag: address.tag, proto: connection?.networkProtocolName,
            vpn: network.vpn, proxy: connection?.isProxyConnection == true,
            reused: connection?.isReusedConnection == true,
            result: result, http: http, status: status, duration: Date().timeIntervalSince(sentAt))
        let recent = diagnostics.requestLog.count(within: 600, of: sentAt)
        diagnostics.requestLog.add(entry)
        return (entry, recent)
    }
}

/// The connection a request went over, which URLSession only tells its delegate.
private final class RequestMetrics: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var collected: URLSessionTaskTransactionMetrics?

    var connection: URLSessionTaskTransactionMetrics? {
        lock.lock()
        defer { lock.unlock() }
        return collected
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didFinishCollecting metrics: URLSessionTaskMetrics) {
        lock.lock()
        defer { lock.unlock() }
        collected = metrics.transactionMetrics.last
    }
}
