import WebKit

/// Factory for the single web-view configuration. These settings are fixed decisions;
/// see docs/ARCHITECTURE.md §3 before changing any of them.
enum WebViewConfigurationBuilder {
    /// Name of the JS ⇄ Swift message handler channel (docs/ARCHITECTURE.md §5).
    static let bridgeName = "onlyu"

    static func makeConfiguration(scriptLoader: ScriptLoader) -> WKWebViewConfiguration {
        let configuration = WKWebViewConfiguration()

        // Persistent cookies and storage: keeps the Google sign-in across launches.
        configuration.websiteDataStore = .default()

        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.allowsInlineMediaPlayback = true
        // Scripts must be able to call play() without a user gesture (autoplay, background resume).
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.allowsPictureInPictureMediaPlayback = true
        configuration.preferences.isElementFullscreenEnabled = true

        // Deliberately no `applicationNameForUserAgent`: Google refuses sign-in from
        // web views that identify themselves as embedded apps.

        for script in scriptLoader.makeUserScripts() {
            configuration.userContentController.addUserScript(script)
        }

        return configuration
    }
}
