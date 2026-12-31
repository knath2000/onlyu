import Foundation

extension URL {
    /// youtube.com or one of its subdomains, not a name that only contains it.
    var isYouTube: Bool {
        guard let host = host?.lowercased() else { return false }
        return host == "youtube.com" || host.hasSuffix(".youtube.com")
    }

    /// The valid video ID in `?v=`, on any path: a page's own report of its address.
    var videoIDParameter: String? {
        guard let components = URLComponents(url: self, resolvingAgainstBaseURL: false),
              let value = components.queryItems?.first(where: { $0.name == "v" })?.value,
              value.isYouTubeVideoID else { return nil }
        return value
    }

    /// The video of a YouTube /watch page.
    var watchPageVideoID: String? {
        isYouTube && path == "/watch" ? videoIDParameter : nil
    }

    /// `t=` of a video link: `90`, `90s` or `1h2m3s`.
    var startSeconds: Double? {
        guard let value = URLComponents(url: self, resolvingAgainstBaseURL: false)?
            .queryItems?.first(where: { $0.name == "t" })?.value,
              let match = value.wholeMatch(of: #/(?:(\d{1,3})h)?(?:(\d{1,4})m)?(?:(\d{1,6})s?)?/#), !value.isEmpty else { return nil }
        func number(_ part: Substring?) -> Double { part.flatMap { Double($0) } ?? 0 }
        return number(match.1) * 3600 + number(match.2) * 60 + number(match.3)
    }

    /// A video's 16:9 pictures: a small one that always exists, then a large one that may not.
    static func thumbnails(videoID: String) -> [URL] {
        guard videoID.isYouTubeVideoID else { return [] }
        return ["mqdefault", "hq720"].compactMap { URL(string: "https://i.ytimg.com/vi/\(videoID)/\($0).jpg") }
    }
}
