import Foundation

/// Swift values written as JavaScript source.
enum JSLiteral {
    /// A quoted, escaped string.
    static func string(_ value: String) -> String {
        guard let data = try? JSONSerialization.data(withJSONObject: [value]),
              let array = String(data: data, encoding: .utf8) else { return "\"\"" }
        // JSONSerialization returns `["…"]`; strip the surrounding brackets.
        return String(array.dropFirst().dropLast())
    }
}
