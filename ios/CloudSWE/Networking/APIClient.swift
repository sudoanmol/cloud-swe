import Foundation

/// The real `CloudService`: one method per server route, each a few lines over `send`. It never retries and never
/// makes or changes an operation ID; a caller that retries sends the same request again while its error
/// `isUnanswered`, as the outbox does.
///
/// Every method throws `ServiceError`, or `CancellationError` when its task is cancelled.
nonisolated struct APIClient: CloudService {
    let baseURL: URL
    let session: URLSession
    /// The sign-in token, or nil when signed out.
    let token: @Sendable () async -> String?
    /// Called with the token the server answered 401 to, so the app can sign out.
    var tokenRefused: @Sendable (String) async -> Void = { _ in }
}

// MARK: - Requests

nonisolated extension APIClient {
    enum Method: String {
        case get = "GET", post = "POST", put = "PUT", patch = "PATCH", delete = "DELETE"
    }

    /// A request before the token is added.
    struct Call {
        var method: Method
        var path: [String]
        var query: KeyValuePairs<String, String?> = [:]
        var body: Data?
        var contentType: String?
        /// False only for the sign-in exchange, which has no token yet.
        var authorized = true

        init(_ method: Method, _ path: [String], query: KeyValuePairs<String, String?> = [:]) {
            self.method = method
            self.path = path
            self.query = query
        }

        init(_ method: Method, _ path: [String], json: some Encodable) {
            self.init(method, path)
            // Every request type encodes; a failure here is a programming mistake, not a server answer.
            guard let body = try? JSONEncoder.cloudSWE.encode(json) else { preconditionFailure("A request didn't encode") }
            self.body = body
            contentType = "application/json"
        }
    }

    /// `base` with `path` appended one percent-encoded segment at a time and `query` encoded strictly, so a segment
    /// or value can hold `/`, `?`, `+` or `%` and still arrive as written. A nil value leaves its name out.
    static func url(base: URL, path: [String], query: KeyValuePairs<String, String?> = [:]) -> URL {
        let root = base.absoluteString
        var text = (root.hasSuffix("/") ? root : root + "/") + path.map(encoded).joined(separator: "/")
        let pairs = query.compactMap { name, value in value.map { encoded(name) + "=" + encoded($0) } }
        if !pairs.isEmpty { text += "?" + pairs.joined(separator: "&") }
        guard let url = URL(string: text) else { preconditionFailure("A route didn't make a URL: \(path)") }
        return url
    }

    /// RFC 3986's unreserved characters stay; everything else is percent-encoded.
    private static let unreserved = CharacterSet(charactersIn:
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~")

    private static func encoded(_ part: String) -> String {
        part.addingPercentEncoding(withAllowedCharacters: unreserved) ?? part
    }

    /// The `URLRequest` for a call, with the token when it needs one. Throws `.signedOut` when there is none.
    func urlRequest(for call: Call) async throws(ServiceError) -> (URLRequest, token: String?) {
        var request = URLRequest(url: Self.url(base: baseURL, path: call.path, query: call.query))
        request.httpMethod = call.method.rawValue
        request.httpBody = call.body
        if let contentType = call.contentType { request.setValue(contentType, forHTTPHeaderField: "Content-Type") }
        guard call.authorized else { return (request, nil) }
        guard let token = await token() else { throw .signedOut }
        request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        return (request, token)
    }
}

// MARK: - Sending

nonisolated extension APIClient {
    /// Sends a call once and returns its 2xx answer. Any other status, or no answer, throws.
    @concurrent func answer(_ call: Call) async throws -> (data: Data, response: HTTPURLResponse) {
        var (request, token) = try await urlRequest(for: call)
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw Self.transportError(error)
        }
        guard let http = response as? HTTPURLResponse else { throw ServiceError.badAnswer(status: 0) }
        guard (200..<300).contains(http.statusCode) else {
            throw await failure(status: http.statusCode, body: data, token: token)
        }
        return (data, http)
    }

    /// Sends a call and decodes its JSON answer, off the main actor, because a snapshot can be large to read.
    @concurrent func send<Response: Decodable & Sendable>(_ call: Call) async throws -> Response {
        let (data, response) = try await answer(call)
        do {
            return try JSONDecoder.cloudSWE.decode(Response.self, from: data)
        } catch {
            throw ServiceError.badAnswer(status: response.statusCode)
        }
    }

    /// What a non-2xx status means. A 401 also tells the app its token was refused.
    func failure(status: Int, body: Data, token: String?) async -> ServiceError {
        if status == 401 {
            if let token { await tokenRefused(token) }
            return .signedOut
        }
        guard let error = try? JSONDecoder.cloudSWE.decode(ApiError.self, from: body) else {
            return .badAnswer(status: status)
        }
        return .api(code: error.error.code, message: error.error.message, status: status)
    }

    /// A request that got no answer. A cancelled task stays a cancellation; everything else is `.noAnswer`.
    static func transportError(_ error: any Error) -> any Error {
        if error is CancellationError || Task.isCancelled { return CancellationError() }
        return ServiceError.noAnswer
    }
}
