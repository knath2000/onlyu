import WebKit

/// The watch page's `native-player.js`, for both players: its state, details, likes and panels.
@MainActor
struct PlayerPage {
    let webView: () -> WKWebView?

    /// `call` is a call on `window.__onlyuNativePlayer`. Nil if the page isn't there or throws.
    func call(_ call: String, completion: ((Any?) -> Void)? = nil) {
        let js = "(function(){try{var p=window.__onlyuNativePlayer;return p&&!p.passive?p.\(call):null;}catch(e){return null;}})()"
        guard let webView = webView() else {
            completion?(nil)
            return
        }
        webView.evaluateJavaScript(js) { result, _ in completion?(result) }
    }

    func text(_ call: String) async -> String? {
        await withCheckedContinuation { continuation in
            self.call(call) { continuation.resume(returning: $0 as? String) }
        }
    }

    /// Nil until the page is on this video.
    func details(of videoId: String) async -> VideoDetails? {
        guard let data = await text("details('\(videoId)')")?.data(using: .utf8),
              let details = try? JSONDecoder().decode(VideoDetails.self, from: data),
              details.videoId == videoId else { return nil }
        return details
    }

    /// Presses the page's like or dislike. The new state once the page shows it; nil if it never does
    /// (signed out, say).
    func rate(_ videoId: String, like: Bool) async -> String? {
        guard let before = await text("rate('\(videoId)','\(like ? "like" : "dislike")')") else { return nil }
        for delay in [0.3, 0.7, 1.5] {
            try? await Task.sleep(for: .seconds(delay))
            if Task.isCancelled { return nil }
            if let now = await text("currentLike('\(videoId)')"), now != before { return now }
        }
        return nil
    }
}
