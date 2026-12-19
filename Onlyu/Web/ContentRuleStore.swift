import Foundation
import WebKit

/// Compiles and caches the bundled ad-blocking content rule list (docs/ARCHITECTURE.md §6).
/// Compilation is asynchronous and its completion may run on any queue: callers must hop
/// to the main actor before touching the web view configuration.
enum ContentRuleStore {
    /// Bump the suffix whenever `adblock-rules.json` changes: the store returns the
    /// previously compiled list for an identifier that already exists.
    static let identifier = "onlyu-adblock-rules-v1"
    static let resourceName = "adblock-rules"

    static func load(completion: @escaping (WKContentRuleList?) -> Void) {
        guard let store = WKContentRuleListStore.default() else {
            NSLog("[Onlyu] content rule store unavailable")
            completion(nil)
            return
        }

        store.lookUpContentRuleList(forIdentifier: identifier) { cached, _ in
            if let cached {
                completion(cached)
                return
            }
            guard let url = Bundle.main.url(forResource: resourceName, withExtension: "json"),
                  let encoded = try? String(contentsOf: url, encoding: .utf8) else {
                NSLog("[Onlyu] content rules resource missing: \(resourceName).json")
                completion(nil)
                return
            }
            store.compileContentRuleList(forIdentifier: identifier, encodedContentRuleList: encoded) { list, error in
                if let error {
                    NSLog("[Onlyu] content rule compile failed: \(error.localizedDescription)")
                }
                completion(list)
            }
        }
    }
}
