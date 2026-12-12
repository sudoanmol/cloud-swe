import Foundation
import Synchronization
import Testing

@testable import CloudSWE

/// A request as the stub server saw it, body included.
nonisolated struct SeenRequest: Sendable {
    let method: String
    let url: URL
    let headers: [String: String]
    let body: Data?
    let timeout: TimeInterval

    /// The path and query exactly as sent, percent-encoding included, such as `/v1/sessions?limit=20`.
    var target: String {
        let path = url.path(percentEncoded: true)
        return url.query(percentEncoded: true).map { path + "?" + $0 } ?? path
    }

    func header(_ name: String) -> String? {
        headers.first { $0.key.caseInsensitiveCompare(name) == .orderedSame }?.value
    }
}

/// How the stub server answers one request.
nonisolated struct StubReply: Sendable {
    enum End: Sendable {
        case finish
        case fail(URLError.Code)
        /// Keep the connection open until the client closes it.
        case hold
    }

    var status = 200
    var headers: [String: String] = ["Content-Type": "application/json"]
    var chunks: [Data] = []
    var end = End.finish
    /// Fail with this before any response arrives.
    var transportError: URLError.Code?

    static func json(_ text: String, status: Int = 200) -> StubReply {
        StubReply(status: status, chunks: [Data(text.utf8)])
    }

    static func fixture(_ name: String, status: Int = 200) throws -> StubReply {
        StubReply(status: status, chunks: [try Fixtures.data(name)])
    }

    static func empty(status: Int) -> StubReply {
        StubReply(status: status, headers: [:])
    }

    static func noAnswer(_ code: URLError.Code = .notConnectedToInternet) -> StubReply {
        StubReply(transportError: code)
    }

    static func apiError(_ code: String, status: Int, message: String = "Plain words.") -> StubReply {
        json(#"{ "error": { "code": "\#(code)", "message": "\#(message)" } }"#, status: status)
    }

    /// A `text/event-stream` answer.
    static func events(_ chunks: [String], end: End = .finish) -> StubReply {
        StubReply(headers: ["Content-Type": "text/event-stream"], chunks: chunks.map { Data($0.utf8) }, end: end)
    }
}

/// A fake server for one test: its own host, its own ephemeral `URLSession` with `StubURLProtocol` registered, and
/// a record of every request. Tests run in parallel, so each makes its own.
nonisolated final class StubServer: Sendable {
    typealias Handler = @Sendable (SeenRequest) throws -> StubReply

    private struct State {
        var requests: [SeenRequest] = []
        var stops = 0
    }

    let host = "\(UUID().uuidString.lowercased()).stub.test"
    let session: URLSession
    let handler: Handler
    private let state = Mutex(State())

    private static let servers = Mutex<[String: StubServer]>([:])

    init(_ handler: @escaping Handler) {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubURLProtocol.self]
        session = URLSession(configuration: configuration)
        self.handler = handler
        Self.servers.withLock { $0[host] = self }
    }

    /// Answers every request with the same reply.
    convenience init(always reply: StubReply) {
        self.init { _ in reply }
    }

    var baseURL: URL { URL(string: "https://\(host)")! }

    var requests: [SeenRequest] { state.withLock { $0.requests } }
    /// How many connections the client closed before they finished.
    var stops: Int { state.withLock { $0.stops } }

    func client(token: String? = "test-token", refused: @escaping @Sendable (String) async -> Void = { _ in }) -> APIClient {
        APIClient(baseURL: baseURL, session: session, token: { token }, tokenRefused: refused)
    }

    fileprivate static func server(for request: URLRequest) -> StubServer? {
        guard let host = request.url?.host() else { return nil }
        return servers.withLock { $0[host] }
    }

    fileprivate func record(_ request: SeenRequest) {
        state.withLock { $0.requests.append(request) }
    }

    fileprivate func stopped() {
        state.withLock { $0.stops += 1 }
    }
}

nonisolated final class StubURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool {
        StubServer.server(for: request) != nil
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    private var finished = false

    override func startLoading() {
        guard let server = StubServer.server(for: request), let client, let url = request.url else { return }
        let seen = SeenRequest(
            method: request.httpMethod ?? "GET", url: url, headers: request.allHTTPHeaderFields ?? [:],
            body: request.httpBody ?? request.httpBodyStream.map(Self.read), timeout: request.timeoutInterval)
        server.record(seen)
        let reply: StubReply
        do {
            reply = try server.handler(seen)
        } catch {
            finished = true
            client.urlProtocol(self, didFailWithError: error)
            return
        }
        if let code = reply.transportError {
            finished = true
            client.urlProtocol(self, didFailWithError: URLError(code))
            return
        }
        let response = HTTPURLResponse(url: url, statusCode: reply.status, httpVersion: "HTTP/1.1", headerFields: reply.headers)!
        client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for chunk in reply.chunks { client.urlProtocol(self, didLoad: chunk) }
        switch reply.end {
        case .finish:
            finished = true
            client.urlProtocolDidFinishLoading(self)
        case .fail(let code):
            // A moment later, as a real connection drops: `URLSession` may drop data a failure arrives with.
            finished = true
            DispatchQueue.global().asyncAfter(deadline: .now() + .milliseconds(200)) {
                client.urlProtocol(self, didFailWithError: URLError(code))
            }
        case .hold:
            break
        }
    }

    override func stopLoading() {
        if !finished { StubServer.server(for: request)?.stopped() }
    }

    private static func read(_ stream: InputStream) -> Data {
        stream.open()
        defer { stream.close() }
        var data = Data()
        var buffer = [UInt8](repeating: 0, count: 16 * 1024)
        while true {
            let count = stream.read(&buffer, maxLength: buffer.count)
            guard count > 0 else { break }
            data.append(buffer, count: count)
        }
        return data
    }
}

/// A fixture decoded as the type the comparison needs.
nonisolated func fixture<T: Decodable>(_ name: String, as type: T.Type = T.self) throws -> T {
    try JSONDecoder.cloudSWE.decode(type, from: Fixtures.data(name))
}

/// Waits up to five seconds for `condition`, checking every 10 ms.
func eventually(_ condition: () -> Bool, sourceLocation: SourceLocation = #_sourceLocation) async throws {
    for _ in 0..<500 {
        if condition() { return }
        try await Task.sleep(for: .milliseconds(10))
    }
    Issue.record("The condition never held", sourceLocation: sourceLocation)
}

/// Records the tokens a client reported as refused.
nonisolated final class RefusedTokens: Sendable {
    private let tokens = Mutex<[String]>([])
    var all: [String] { tokens.withLock { $0 } }

    var callback: @Sendable (String) async -> Void {
        { token in self.tokens.withLock { $0.append(token) } }
    }
}
