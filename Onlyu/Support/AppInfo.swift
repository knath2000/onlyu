import Foundation

/// App version information shown in diagnostics.
enum AppInfo {
    static var versionString: String {
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "?"
        let build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "?"
        return "\(version) (\(build))"
    }

    /// Phone or simulator, hardware model and iOS version.
    static var deviceDescription: String {
        #if targetEnvironment(simulator)
        let kind = "simulator"
        let model = ProcessInfo.processInfo.environment["SIMULATOR_MODEL_IDENTIFIER"] ?? "?"
        #else
        let kind = "phone"
        var info = utsname()
        uname(&info)
        let model = withUnsafeBytes(of: &info.machine) { String(decoding: $0.prefix(while: { $0 != 0 }), as: UTF8.self) }
        #endif
        return "\(kind) \(model), iOS \(ProcessInfo.processInfo.operatingSystemVersionString)"
    }
}
