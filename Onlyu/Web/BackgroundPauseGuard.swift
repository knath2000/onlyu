import ObjectiveC
import UIKit
import WebKit

/// Stops WebKit pausing the video when the app enters the background.
///
/// `WKContentView _applicationDidEnterBackground` (private) tells the page, and WebKit then
/// interrupts every media element with video, which is an audible gap. While armed, the call
/// is skipped for the one web view that owns playback; every other call reaches WebKit.
/// If an iOS update removes the class or method, nothing is replaced and the recovery paths
/// in `BackgroundPlaybackKeeper` work as before.
@MainActor
final class BackgroundPauseGuard {
    private typealias Original = @convention(c) (AnyObject, Selector) -> Void

    private static let className = "WKContentView"
    private static let selector = NSSelectorFromString("_applicationDidEnterBackground")
    private static var original: Original?
    private static weak var current: BackgroundPauseGuard?

    private let webViewProvider: () -> WKWebView?
    private let diagnostics: DiagnosticsStore
    private weak var armedWebView: WKWebView?
    /// The content view whose call was skipped, until it is delivered or the app returns.
    private weak var skippedView: UIView?

    init(webViewProvider: @escaping () -> WKWebView?, diagnostics: DiagnosticsStore) {
        self.webViewProvider = webViewProvider
        self.diagnostics = diagnostics
        Self.current = self
        let installed = Self.install()
        log(installed ? "pause guard: installed" : "pause guard: unavailable on this iOS version",
            level: installed ? "info" : "warn")
    }

    /// True when WebKit's next background pause for the armed web view will be skipped.
    var isArmed: Bool { Self.original != nil && armedWebView != nil }

    func arm(_ webView: WKWebView) {
        guard Self.original != nil else { return }
        armedWebView = webView
        log("pause guard: armed")
    }

    /// The app is active again, or a new departure is starting.
    func disarm() {
        armedWebView = nil
        skippedView = nil
    }

    /// Playback was paused deliberately while away: let WebKit hear about the background
    /// after all, so the page can go idle.
    func deliverSkipped(reason: String) {
        armedWebView = nil
        guard let view = skippedView, let original = Self.original else { return }
        skippedView = nil
        original(view, Self.selector)
        log("pause guard: delivered the skipped call (\(reason))")
    }

    private func shouldSkip(_ view: UIView) -> Bool {
        var ancestor = view.superview
        while let candidate = ancestor, !(candidate is WKWebView) { ancestor = candidate.superview }
        guard let webView = ancestor as? WKWebView, webView === webViewProvider() else { return false }
        guard webView === armedWebView else {
            log("pause guard: not armed, WebKit told about the background")
            return false
        }
        skippedView = view
        log("pause guard: skipped WebKit's background pause")
        return true
    }

    private static func install() -> Bool {
        if original != nil { return true }
        guard let cls = NSClassFromString(className),
              let method = class_getInstanceMethod(cls, selector),
              method_getNumberOfArguments(method) == 2 else { return false }
        let previous = unsafeBitCast(method_getImplementation(method), to: Original.self)
        original = previous
        let replacement: @convention(block) (AnyObject) -> Void = { object in
            nonisolated(unsafe) let view = object
            let skip = Thread.isMainThread && MainActor.assumeIsolated {
                guard let view = view as? UIView else { return false }
                return current?.shouldSkip(view) ?? false
            }
            if !skip { previous(view, NSSelectorFromString("_applicationDidEnterBackground")) }
        }
        let implementation = imp_implementationWithBlock(replacement)
        // Add to the class itself first, so an inherited method is not changed for its parent.
        if !class_addMethod(cls, selector, implementation, method_getTypeEncoding(method)) {
            method_setImplementation(method, implementation)
        }
        return true
    }

    private func log(_ message: String, level: String = "debug") {
        Log.background.debug("\(message, privacy: .public)")
        diagnostics.appendLog(script: "background", level: level, message: message)
    }
}
