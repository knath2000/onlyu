import Foundation
import Network

/// Which network the phone is on, for Diagnostics and for how far ahead video is loaded.
@MainActor
final class NetworkMonitor {
    struct State: Equatable {
        /// wifi, cellular, wired, other or unknown.
        var kind = "unknown"
        var ipv4 = false
        var ipv6 = false
        var lowData = false
        /// Cellular, or a phone's hotspot.
        var expensive = false
        /// An interface that is none of the above is in use, which a VPN is.
        var vpn = false

        /// Loading far ahead costs nothing here.
        var isGenerous: Bool { (kind == "wifi" || kind == "wired") && !lowData && !expensive }

        var description: String {
            "\(kind) ipv4=\(ipv4 ? 1 : 0) ipv6=\(ipv6 ? 1 : 0) lowData=\(lowData ? 1 : 0) expensive=\(expensive ? 1 : 0) vpn=\(vpn ? 1 : 0)"
        }
    }

    private(set) var state = State()
    /// Not called for the first answer.
    var onChange: ((State, State) -> Void)?

    private let monitor = NWPathMonitor()

    init() {
        monitor.pathUpdateHandler = { [weak self] path in
            let state = Self.state(path)
            Task { @MainActor [weak self] in self?.update(state) }
        }
        monitor.start(queue: DispatchQueue(label: "com.knath88.onlyu.network"))
    }

    deinit { monitor.cancel() }

    private func update(_ new: State) {
        let old = state
        guard new != old else { return }
        state = new
        if old.kind != "unknown" { onChange?(old, new) }
    }

    private nonisolated static func state(_ path: NWPath) -> State {
        let kind: String
        if path.status != .satisfied {
            kind = "offline"
        } else if path.usesInterfaceType(.cellular) {
            kind = "cellular"
        } else if path.usesInterfaceType(.wifi) {
            kind = "wifi"
        } else if path.usesInterfaceType(.wiredEthernet) {
            kind = "wired"
        } else {
            kind = "other"
        }
        return State(kind: kind, ipv4: path.supportsIPv4, ipv6: path.supportsIPv6,
                     lowData: path.isConstrained, expensive: path.isExpensive, vpn: path.usesInterfaceType(.other))
    }
}
