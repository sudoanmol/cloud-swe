import Foundation

/// `GET …/c/:conversationId/events`: the conversation's server-sent events, one connection per call.
nonisolated extension APIClient {
    /// Long enough to never fire: the stream's own heartbeat and `ConversationStore`'s 30-second rule decide when a
    /// quiet connection is dead, not `URLSession`'s 60-second default.
    static let streamTimeout: TimeInterval = 60 * 60 * 24 * 365

    /// A non-200 answer's body is read up to this many bytes, enough for any `ApiError`.
    private static let errorBodyLimit = 64 * 1024

    /// The event kinds this app applies. A frame of one of them that doesn't decode ends the stream; any other kind
    /// that doesn't decode is skipped.
    private static let knownKinds: Set<String> = ["snapshot", "entries", "session", "live"]

    /// Opens the stream. A frame of a kind this app doesn't know, whose data isn't a `SessionEvent`, is skipped. The
    /// stream finishes throwing `.noAnswer` when the connection drops or the server ends it, `.badAnswer(status: 200)`
    /// when an event of a known kind doesn't decode, or the mapped `ServiceError` for a status other than 200. It
    /// never reconnects. Ending the consumer's task, or dropping the stream, closes the connection.
    func events(of conversation: ConversationRef, resume: StreamResume) -> AsyncThrowingStream<StreamMessage, any Error> {
        var call = Call(.get, ["v1", "sessions", conversation.session.rawValue,
                               "conversations", conversation.conversation.rawValue, "events"])
        var lastEventID: String?
        switch resume {
        case .fresh: break
        case .lastEventID(let id): lastEventID = id
        case .after(let entry): call.query = EventsQuery(after: entry).queryItems
        }
        let (stream, continuation) = AsyncThrowingStream<StreamMessage, any Error>.makeStream()
        let task = Task {
            do {
                try await read(call, lastEventID: lastEventID, into: continuation)
            } catch {
                continuation.finish(throwing: error)
            }
        }
        continuation.onTermination = { _ in task.cancel() }
        return stream
    }

    /// Reads one connection to its end. It only returns by throwing: an ended stream is `.noAnswer`.
    @concurrent private func read(
        _ call: Call, lastEventID: String?, into continuation: AsyncThrowingStream<StreamMessage, any Error>.Continuation
    ) async throws {
        var (request, token) = try await urlRequest(for: call)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        if let lastEventID { request.setValue(lastEventID, forHTTPHeaderField: "Last-Event-ID") }
        request.timeoutInterval = Self.streamTimeout
        let decoder = JSONDecoder.cloudSWE
        do {
            let (bytes, response) = try await session.bytes(for: request)
            guard let http = response as? HTTPURLResponse else { throw ServiceError.badAnswer(status: 0) }
            guard http.statusCode == 200 else {
                var body = Data()
                for try await byte in bytes where body.count < Self.errorBodyLimit { body.append(byte) }
                throw await failure(status: http.statusCode, body: body, token: token)
            }
            var parser = ServerSentEventParser()
            for try await byte in bytes {
                guard let frame = parser.feed(byte) else { continue }
                let event: SessionEvent
                do {
                    event = try decoder.decode(SessionEvent.self, from: frame.payload)
                } catch {
                    // Skipping a known event would leave the chat waiting for it: a lost snapshot spins forever,
                    // and every later `entries` misses its `after` and reopens at once. Ending lets the store back off.
                    if let kind = frame.event, Self.knownKinds.contains(kind) { throw ServiceError.badAnswer(status: 200) }
                    continue
                }
                continuation.yield(StreamMessage(id: frame.id, event: event))
            }
        } catch let error as ServiceError {
            throw error
        } catch {
            throw Self.transportError(error)
        }
        throw ServiceError.noAnswer
    }
}
