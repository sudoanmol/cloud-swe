import Foundation

/// `GET …/c/:conversationId/events`: the conversation's server-sent events, one connection per call.
nonisolated extension APIClient {
    /// Long enough to never fire: the stream's own heartbeat and `ConversationStore`'s 30-second rule decide when a
    /// quiet connection is dead, not `URLSession`'s 60-second default.
    static let streamTimeout: TimeInterval = 60 * 60 * 24 * 365

    /// A non-200 answer's body is read up to this many bytes, enough for any `ApiError`.
    private static let errorBodyLimit = 64 * 1024

    /// Opens the stream. A frame whose data isn't a `SessionEvent` is skipped. The stream finishes throwing
    /// `.noAnswer` when the connection drops or the server ends it, or the mapped `ServiceError` for a status other
    /// than 200. It never reconnects. Ending the consumer's task, or dropping the stream, closes the connection.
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
                guard let frame = parser.feed(byte),
                    let event = try? decoder.decode(SessionEvent.self, from: Data(frame.data.utf8))
                else { continue }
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
