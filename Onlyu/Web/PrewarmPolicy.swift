/// When the watch page may be prewarmed. No UIKit, so `scripts/tests/browser` runs it on the Mac.
enum PrewarmPolicy {
    struct Network: Equatable {
        var satisfied: Bool
        /// Low Data Mode.
        var constrained: Bool
        /// wifi, cellular or other.
        var kind: String
    }

    /// `ONLYU_WATCH_PREWARM=0` always disables prewarm; `=1` forces it whenever the network is
    /// satisfied, even in Low Data Mode. Anything else leaves it automatic.
    static func override(_ raw: String?) -> Bool? {
        switch raw {
        case "0": return false
        case "1": return true
        default: return nil
        }
    }

    /// Why prewarm shouldn't run, or nil if it may. `network` is nil until it is known.
    static func skipReason(override: Bool?, isActive: Bool, network: Network?) -> String? {
        if override == false { return "disabled" }
        if !isActive { return "background" }
        guard let network else { return nil }
        if !network.satisfied { return "offline" }
        if network.constrained, override != true { return "low-data-mode" }
        return nil
    }
}
