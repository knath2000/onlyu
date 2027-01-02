// Browser rules harness: the app's real prewarm, miniplayer card, address and stream answer rules, on the Mac.
// Run: scripts/tests/browser/run.sh
import CoreGraphics
import Foundation

var failures = 0
func check(_ passed: Bool, _ name: String) {
    if !passed {
        failures += 1
        print("FAILED: \(name)")
    }
}

// MARK: Prewarm

let wifi = PrewarmPolicy.Network(satisfied: true, constrained: false, kind: "wifi")
let lowData = PrewarmPolicy.Network(satisfied: true, constrained: true, kind: "cellular")
let offline = PrewarmPolicy.Network(satisfied: false, constrained: true, kind: "other")
func skip(_ override: Bool?, _ isActive: Bool, _ network: PrewarmPolicy.Network?) -> String? {
    PrewarmPolicy.skipReason(override: override, isActive: isActive, network: network)
}
check(PrewarmPolicy.override("0") == false, "0 disables")
check(PrewarmPolicy.override("1") == true, "1 forces")
check(PrewarmPolicy.override(nil) == nil && PrewarmPolicy.override("yes") == nil, "anything else is automatic")
check(skip(nil, true, nil) == nil, "network not known yet")
check(skip(nil, true, wifi) == nil, "allowed on a normal network")
check(skip(false, false, offline) == "disabled", "disabled comes first")
check(skip(true, false, wifi) == "background", "never off screen, even forced")
check(skip(nil, true, offline) == "offline", "offline before Low Data Mode")
check(skip(true, true, offline) == "offline", "offline even when forced")
check(skip(nil, true, lowData) == "low-data-mode", "Low Data Mode")
check(skip(true, true, lowData) == nil, "forced in Low Data Mode")

// MARK: Miniplayer card

let portrait = CGRect(x: 0, y: 0, width: 400, height: 800)
let landscape = CGRect(x: 0, y: 0, width: 800, height: 400)
let none: (top: CGFloat, left: CGFloat, bottom: CGFloat, right: CGFloat) = (0, 0, 0, 0)
func card(_ corner: MiniplayerCardLayout.Corner, _ bounds: CGRect = portrait,
          _ insets: (top: CGFloat, left: CGFloat, bottom: CGFloat, right: CGFloat) = none) -> CGRect {
    MiniplayerCardLayout.frame(in: bounds, insets: insets, corner: corner)
}
func near(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) < 0.01 }
check(near(card(.topLeft).width, 232) && near(card(.topLeft).height, 130.5), "portrait size is 58% and 16:9")
check(near(card(.topLeft, landscape).width, 272), "landscape size is 34%")
check(near(card(.topLeft, CGRect(x: 0, y: 0, width: 1000, height: 2000)).width, 300), "portrait size limit")
check(near(card(.topLeft).minX, 12) && near(card(.topLeft).minY, 60), "top left, below the header")
check(near(card(.topRight).maxX, 388), "top right")
check(near(card(.bottomLeft).maxY, 788), "bottom left")
check(near(card(.bottomRight).maxX, 388) && near(card(.bottomRight).maxY, 788), "bottom right")
let notch = card(.bottomRight, landscape, (0, 59, 21, 59))
check(near(notch.maxX, 741) && near(notch.maxY, 367), "safe area")

func released(_ x: CGFloat, _ y: CGFloat, _ velocity: CGPoint = .zero) -> MiniplayerCardLayout.Corner {
    MiniplayerCardLayout.corner(releasedAt: CGPoint(x: x, y: y), velocity: velocity, in: portrait)
}
check(released(100, 100) == .topLeft && released(300, 100) == .topRight, "nearest top corner")
check(released(100, 700) == .bottomLeft && released(300, 700) == .bottomRight, "nearest bottom corner")
check(released(300, 700, CGPoint(x: -2000, y: 0)) == .bottomLeft, "a flick carries it across")
check(released(300, 700, CGPoint(x: 0, y: -4000)) == .topRight, "a flick carries it up")
let dragged = MiniplayerCardLayout.dragged(card(.bottomRight), by: CGPoint(x: 500, y: -5000), in: portrait)
check(near(dragged.maxX, 400) && near(dragged.minY, 0), "a drag stays on screen")

// MARK: Addresses and JavaScript text

func url(_ text: String) -> URL { URL(string: text)! }
check(url("https://m.youtube.com/").isYouTube && url("https://YouTube.com/").isYouTube, "YouTube hosts")
check(!url("https://youtube.com.example.org/").isYouTube, "lookalike ending")
check(!url("https://notyoutube.com/").isYouTube, "lookalike start")
check(!url("about:blank").isYouTube, "no host")
check(url("https://m.youtube.com/watch?t=5&v=dQw4w9WgXcQ").watchPageVideoID == "dQw4w9WgXcQ", "watch page")
check(url("https://m.youtube.com/results?v=dQw4w9WgXcQ").watchPageVideoID == nil, "not a watch page")
check(url("https://youtube.com.example.org/watch?v=dQw4w9WgXcQ").watchPageVideoID == nil, "lookalike watch page")
check(url("https://m.youtube.com/watch?v=bad").watchPageVideoID == nil, "invalid video ID")
check(url("/watch?v=dQw4w9WgXcQ&t=1633s").startSeconds == 1633, "start time in seconds")
check(url("/watch?v=dQw4w9WgXcQ&t=90").startSeconds == 90, "start time without a unit")
check(url("/watch?v=dQw4w9WgXcQ&t=1h2m3s").startSeconds == 3723, "start time in hours, minutes and seconds")
check(url("/watch?v=dQw4w9WgXcQ").startSeconds == nil, "no start time")
check(url("/watch?v=dQw4w9WgXcQ&t=soon").startSeconds == nil && url("/watch?v=a&t=").startSeconds == nil, "not a time")
check(URL.thumbnails(videoID: "dQw4w9WgXcQ").map(\.absoluteString) == [
    "https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg", "https://i.ytimg.com/vi/dQw4w9WgXcQ/hq720.jpg"
], "16:9 thumbnails, the small one first")
if case let .openWatch(id, _, _, _, hasProgress)? = BridgeMessage(body: ["type": "openWatch", "videoId": "dQw4w9WgXcQ", "hasProgress": true]) {
    check(id == "dQw4w9WgXcQ" && hasProgress, "a tap says whether the video was partly watched")
} else { check(false, "openWatch decodes") }
if case let .openWatch(_, _, _, _, hasProgress)? = BridgeMessage(body: ["type": "openWatch", "videoId": "dQw4w9WgXcQ"]) {
    check(!hasProgress, "not watched unless it says so")
} else { check(false, "openWatch decodes") }
check(url("/watch?v=dQw4w9WgXcQ").videoIDParameter == "dQw4w9WgXcQ", "relative address")

for text in ["plain", "it's \"quoted\"", "back\\slash", "line\nbreak", "</script>", "日本語 🎬", ""] {
    let literal = JSLiteral.string(text)
    let back = (try? JSONSerialization.jsonObject(with: Data("[\(literal)]".utf8))) as? [String]
    check(literal.hasPrefix("\"") && literal.hasSuffix("\"") && back == [text], "literal of \(text.debugDescription)")
}

// MARK: Stream answers

func answer(_ json: String, http: Int = 200) -> NativeStreamAnswer { NativeStreamAnswer(data: Data(json.utf8), http: http) }
func refusal(_ answer: NativeStreamAnswer) -> NativeStreamRefusal? {
    if case let .failure(refusal) = answer.stream { return refusal }
    return nil
}
let hls = #""streamingData":{"hlsManifestUrl":"https://example.com/a.m3u8"}"#
let ok = answer(#"{"playabilityStatus":{"status":"OK"},\#(hls)}"#)
check((try? ok.stream.get()) == url("https://example.com/a.m3u8") && ok.outcome == .ok, "playable")
// --- what the page reports while it draws the picture -------------------------------------
if case let .nativePlayer(m)? = BridgeMessage(body: ["type": "nativePlayer", "action": "page", "videoId": "abcdefghijk",
    "playing": true, "waiting": false, "ended": false, "live": true, "needs": true, "picture": true, "pip": false,
    "duration": 0, "buffered": 12.5, "rate": 1.5] as [String: Any]) {
    check(m.playing == true && m.waiting == false && m.ended == false && m.live == true && m.needs == true, "page state")
    check(m.picture == true && m.pip == false && m.duration == 0 && m.buffered == 12.5 && m.rate == 1.5, "page numbers")
} else { check(false, "page report decodes") }

let live = answer(#"{"playabilityStatus":{"status":"OK"},"videoDetails":{"isLive":true},\#(hls)}"#)
check(refusal(live)?.isLive == true && refusal(live)?.isBlock == false, "live")
let bot = answer(#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm you’re not a bot"}}"#)
check(refusal(bot)?.isBlock == true && refusal(bot)?.reason.contains("not a bot") == true, "bot check")
let age = answer(#"{"playabilityStatus":{"status":"LOGIN_REQUIRED","reason":"Sign in to confirm your age"}}"#)
check(refusal(age)?.isBlock == false, "a sign-in isn't a block")
for status in [403, 429] {
    check(refusal(answer("", http: status))
        == NativeStreamRefusal(reason: "YouTube refused the request (\(status)).", isBlock: true), "http \(status)")
}
let empty = answer(#"{"playabilityStatus":{"status":"OK"}}"#)
check(refusal(empty) == NativeStreamRefusal(reason: "YouTube didn't offer a stream for this video."), "no manifest")
let junk = answer("<html>")
check(junk.status == "?" && junk.reason == "-" && refusal(junk) != nil, "not JSON")

if failures > 0 { exit(1) }
print("browser rules harness: all checks passed")
