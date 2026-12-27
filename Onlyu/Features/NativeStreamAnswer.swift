import Foundation

/// Why YouTube didn't give the native player a stream.
struct NativeStreamRefusal: Error, Equatable {
    let reason: String
    var isLive = false
    /// A bot check, 403 or 429.
    var isBlock = false
}

/// YouTube's answer to the native player's request. No UIKit, so `scripts/tests/browser` runs it
/// on the Mac.
struct NativeStreamAnswer {
    let http: Int
    /// "?" when the answer has none.
    let status: String
    /// "-" when the answer has none.
    let reason: String
    let isLive: Bool
    let manifest: URL?

    init(data: Data, http: Int) {
        let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        let playability = json?["playabilityStatus"] as? [String: Any]
        let streaming = json?["streamingData"] as? [String: Any]
        self.http = http
        status = playability?["status"] as? String ?? "?"
        reason = String((playability?["reason"] as? String ?? "-").prefix(120))
        isLive = (json?["videoDetails"] as? [String: Any])?["isLive"] as? Bool ?? false
        manifest = (streaming?["hlsManifestUrl"] as? String).flatMap { URL(string: $0) }
    }

    var outcome: NativeRequestLog.Outcome {
        NativeRequestLog.classify(http: http, status: status, reason: reason)
    }

    var stream: Result<URL, NativeStreamRefusal> {
        if http == 200, status == "OK", !isLive, let manifest { return .success(manifest) }
        let text = http != 200 ? "YouTube refused the request (\(http))."
            : reason != "-" ? "YouTube's answer: \u{201C}\(reason)\u{201D}"
            : "YouTube didn't offer a stream for this video."
        return .failure(NativeStreamRefusal(reason: text, isLive: isLive, isBlock: outcome.isBlock))
    }
}
