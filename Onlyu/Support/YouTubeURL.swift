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
}
