#if ONLYU_NATIVE_VIDEO_SPIKE
import Foundation
import Network

/// A small HTTP server for AVPlayer, to this device only: it is bound to 127.0.0.1 and every address
/// carries a random path. AVPlayer loads HLS media segments over HTTP; a resource loader can't
/// supply them.
final class LoopbackServer: @unchecked Sendable {
    struct Content {
        let type: String
        let data: Data
    }

    /// Asked with a file name; may answer later, from any thread. Nil is "not found". AVPlayer gives
    /// up on a server that is silent for 2 to 6 s, so a late answer is begun ahead of its content.
    typealias Handler = (String, @escaping (Content?) -> Void) -> Void

    private let handler: Handler
    private let token = UUID().uuidString
    private let queue = DispatchQueue(label: "onlyu.loopback")
    private var listener: NWListener?
    private var connections: [ObjectIdentifier: NWConnection] = [:]

    init(handler: @escaping Handler) { self.handler = handler }

    /// The folder's address once the listener is up.
    func start() async throws -> URL {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        self.listener = listener
        listener.newConnectionHandler = { [weak self] in self?.accept($0) }
        let port: UInt16 = try await withCheckedThrowingContinuation { continuation in
            // Only touched on `queue`.
            nonisolated(unsafe) var resumed = false
            listener.stateUpdateHandler = { state in
                guard !resumed else { return }
                switch state {
                case .ready:
                    resumed = true
                    continuation.resume(returning: listener.port?.rawValue ?? 0)
                case let .failed(error), let .waiting(error):
                    resumed = true
                    continuation.resume(throwing: error)
                case .cancelled:
                    resumed = true
                    continuation.resume(throwing: CancellationError())
                default: break
                }
            }
            listener.start(queue: queue)
        }
        guard let url = URL(string: "http://127.0.0.1:\(port)/\(token)/") else { throw URLError(.badURL) }
        return url
    }

    func stop() {
        queue.async { [self] in
            listener?.cancel()
            listener = nil
            connections.values.forEach { $0.cancel() }
            connections.removeAll()
        }
    }

    // MARK: Connections

    private func accept(_ connection: NWConnection) {
        let id = ObjectIdentifier(connection)
        connections[id] = connection
        connection.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.connections[id] = nil
            default: break
            }
        }
        connection.start(queue: queue)
        read(connection, pending: Data())
    }

    private func read(_ connection: NWConnection, pending: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 16_384) { [weak self] data, _, isComplete, error in
            guard let self else { return }
            var pending = pending
            if let data { pending.append(data) }
            if let end = pending.range(of: Data("\r\n\r\n".utf8)) {
                let head = String(decoding: pending[..<end.lowerBound], as: UTF8.self)
                let rest = Data(pending[end.upperBound...])
                self.answer(head, on: connection) { ok in
                    if ok { self.read(connection, pending: rest) } else { connection.cancel() }
                }
            } else if isComplete || error != nil || pending.count > 65_536 {
                connection.cancel()
            } else {
                self.read(connection, pending: pending)
            }
        }
    }

    private func answer(_ head: String, on connection: NWConnection, then done: @escaping (Bool) -> Void) {
        let lines = head.components(separatedBy: "\r\n")
        let request = (lines.first ?? "").split(separator: " ")
        let prefix = "/\(token)/"
        func send(_ data: Data) {
            connection.send(content: data, completion: .contentProcessed { done($0 == nil) })
        }
        guard request.count >= 2, request[0] == "GET" || request[0] == "HEAD", request[1].hasPrefix(prefix) else {
            return send(Self.failure("404 Not Found"))
        }
        let name = String(request[1].dropFirst(prefix.count))
        // Both only used on `queue`.
        var isAnswered = false
        var isLate = false
        if request[0] == "GET", name.hasSuffix(".m4s"), !lines.contains(where: { $0.lowercased().hasPrefix("range:") }) {
            func wait(_ delay: Double) {
                queue.asyncAfter(deadline: .now() + delay) { [weak self] in
                    guard !isAnswered, let self, self.connections[ObjectIdentifier(connection)] != nil else { return }
                    var data = Data()
                    if !isLate {
                        data = Data(("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nCache-Control: no-store\r\n" +
                                     "Transfer-Encoding: chunked\r\n\r\n").utf8)
                    }
                    isLate = true
                    // An empty box, which players skip.
                    data.append(Data("8\r\n".utf8) + Data([0, 0, 0, 8]) + Data("free\r\n".utf8))
                    connection.send(content: data, completion: .idempotent)
                    wait(1)
                }
            }
            wait(0.5)
        }
        handler(name) { [queue] content in
            queue.async {
                isAnswered = true
                guard let content else { return isLate ? done(false) : send(Self.failure("404 Not Found")) }
                guard isLate else { return send(Self.response(content, lines: lines, isHead: request[0] == "HEAD")) }
                var chunk = Data((String(content.data.count, radix: 16) + "\r\n").utf8)
                chunk.append(content.data)
                chunk.append(Data("\r\n0\r\n\r\n".utf8))
                send(chunk)
            }
        }
    }

    private static func failure(_ status: String) -> Data {
        Data("HTTP/1.1 \(status)\r\nContent-Length: 0\r\n\r\n".utf8)
    }

    private static func response(_ content: Content, lines: [String], isHead: Bool) -> Data {
        let body = content.data
        var status = "200 OK"
        var extra = ""
        var part = body[...]
        if let line = lines.first(where: { $0.lowercased().hasPrefix("range: bytes=") }) {
            let bounds = line.dropFirst("range: bytes=".count).split(separator: "-", omittingEmptySubsequences: false)
            guard bounds.count == 2, let from = Int(bounds[0]), from < body.count else {
                return failure("416 Range Not Satisfiable")
            }
            let to = max(from, min(Int(bounds[1]) ?? body.count - 1, body.count - 1))
            part = body[from...to]
            status = "206 Partial Content"
            extra = "Content-Range: bytes \(from)-\(to)/\(body.count)\r\n"
        }
        var out = Data(("HTTP/1.1 \(status)\r\nContent-Type: \(content.type)\r\nContent-Length: \(part.count)\r\n" +
                        "Accept-Ranges: bytes\r\nCache-Control: no-store\r\n\(extra)\r\n").utf8)
        if !isHead { out.append(part) }
        return out
    }
}
#endif
