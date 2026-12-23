#if DEBUG
import Foundation
import Synchronization

/// Everything behind `SampleService`'s lock.
nonisolated struct SampleBox: Sendable {
    typealias Stream = AsyncThrowingStream<StreamMessage, any Error>.Continuation

    var state: SampleState
    var calls: [SampleCall] = []
    var queued: [SampleRoute: [SampleBehaviour]] = [:]
    var standing: [SampleRoute: SampleBehaviour] = [:]
    /// What each operation ID was used for, so a retry gets the first answer and a reuse is refused.
    var receipts: [OperationID: (call: SampleCall, answer: any Sendable)] = [:]
    var streams: [ConversationRef: [Int: Stream]] = [:]
    /// The beat between the steps of the sample agent's run. Set by `actLikeTheServer()`: new chats then start with a
    /// running sandbox, and a message that starts a run gets a reply. Nil when no agent plays.
    var pace: Duration?
    private var serial = 0

    init(state: SampleState) {
        self.state = state
    }

    /// The time a change is stamped with: the sample clock, so tests and the gallery read the same times every run, or
    /// the real time while the sample plays the agent, so its run's clock ticks as it works.
    var now: Date { pace == nil ? Sample.now : Date() }

    mutating func receive(_ call: SampleCall) -> SampleBehaviour? {
        calls.append(call)
        let route = call.route
        guard queued[route]?.isEmpty == false else { return standing[route] }
        return queued[route]?.removeFirst()
    }

    /// A number no earlier call to this has returned.
    mutating func nextNumber() -> Int {
        serial += 1
        return serial
    }

    // MARK: What the server pushes

    func publish(_ event: SessionEvent, id: EntryID? = nil, to conversation: ConversationRef) {
        for stream in (streams[conversation] ?? [:]).values {
            stream.yield(StreamMessage(id: id?.rawValue, event: event))
        }
    }

    /// Adds entries, and pushes them with the right `after`.
    mutating func commit(_ entries: [Entry], to conversation: ConversationRef) {
        let after = state.entries[conversation]?.last?.id
        state.entries[conversation, default: []] += entries
        publish(.entries(.init(after: after, entries: entries)), id: entries.last?.id, to: conversation)
    }

    mutating func setLive(_ live: LiveState, in conversation: ConversationRef) {
        state.live[conversation] = live
        publish(.live(live), to: conversation)
    }

    /// Changes a session, keeps it and pushes it into the streams of its active conversation.
    @discardableResult
    mutating func change(_ id: SessionID, _ edit: (inout Session) -> Void) throws -> Session {
        let session = try state.session(id).changing(edit)
        state.store(session)
        publish(.session(session), to: ConversationRef(session: id, conversation: session.activeConversationId))
        return session
    }
}

/// A `CloudService` that answers every route from `SampleState` in memory, so screens and store tests run without a
/// network. Mutations change the state the way the server would and push the changed session into open event streams.
/// It never runs an agent on its own unless `actLikeTheServer()` was called.
nonisolated final class SampleService: CloudService {
    let box: Mutex<SampleBox>

    init(_ state: SampleState = .chats) {
        box = Mutex(SampleBox(state: state))
    }

    // MARK: State and calls

    var state: SampleState { box.withLock { $0.state } }

    /// Changes the state directly, as something outside the app would. Nothing is pushed to open streams.
    func update(_ change: (inout SampleState) -> Void) {
        box.withLock { change(&$0.state) }
    }

    /// Every call received, oldest first, failed and held ones included.
    var calls: [SampleCall] { box.withLock { $0.calls } }

    func calls(to route: SampleRoute) -> [SampleCall] { calls.filter { $0.route == route } }

    // MARK: Knobs

    /// Applies to the next call to the route that has no earlier `onNext` waiting for it.
    func onNext(_ route: SampleRoute, _ behaviour: SampleBehaviour) {
        box.withLock { $0.queued[route, default: []].append(behaviour) }
    }

    /// Applies to every call to the route, after any `onNext`.
    func onEvery(_ route: SampleRoute, _ behaviour: SampleBehaviour) {
        box.withLock { $0.standing[route] = behaviour }
    }

    /// The route answers at once again.
    func restore(_ route: SampleRoute) {
        box.withLock { box in
            box.queued[route] = nil
            box.standing[route] = nil
        }
    }

    /// Holds the next call to the route until the returned gate is released.
    @discardableResult func holdNext(_ route: SampleRoute) -> SampleGate {
        let gate = SampleGate()
        onNext(route, .hold(gate))
        return gate
    }

    // MARK: Answering

    /// Records the call, lets a knob have its say, then answers under the lock.
    func answer<Value: Sendable>(
        _ call: SampleCall, _ body: (inout SampleBox) throws -> Value
    ) async throws -> Value {
        let behaviour = box.withLock { $0.receive(call) }
        if let behaviour { try await behave(behaviour) }
        try Task.checkCancellation()
        let result: Result<Value, any Error> = box.withLock { box in
            // Answered on a copy, so a refused call changes nothing.
            var copy = box
            let result = Result { try body(&copy) }
            if case .success = result { box = copy }
            return result
        }
        if case .holdAnswer(let gate) = behaviour { try await gate.pass() }
        return try result.get()
    }

    /// `answer` for a call with an operation ID: a repeat gets the first answer back, and another call under the same
    /// ID is refused.
    func answerOnce<Value: Sendable>(
        _ operation: OperationID, _ call: SampleCall, _ body: (inout SampleBox) throws -> Value
    ) async throws -> Value {
        try await answer(call) { box in
            if let first = box.receipts[operation] {
                try require(first.call == call, else: .operationConflict)
                return try require(first.answer as? Value, else: .operationConflict)
            }
            let value = try body(&box)
            box.receipts[operation] = (call, value)
            return value
        }
    }

    private func behave(_ behaviour: SampleBehaviour) async throws {
        switch behaviour {
        case .fail(let error): throw error
        case .hold(let gate): try await gate.pass()
        case .holdAnswer: break
        case .delay(let duration): try await Task.sleep(for: duration)
        }
    }

    // MARK: Streams

    func events(
        of conversation: ConversationRef, resume: StreamResume
    ) -> AsyncThrowingStream<StreamMessage, any Error> {
        let (behaviour, number) = box.withLock { box in
            (box.receive(.events(conversation, resume)), box.nextNumber())
        }
        let (stream, continuation) = AsyncThrowingStream.makeStream(of: StreamMessage.self, throwing: (any Error).self)
        var opening: Task<Void, Never>?
        if let behaviour {
            opening = Task {
                do {
                    try await behave(behaviour)
                    try Task.checkCancellation()
                    open(conversation, number, continuation)
                } catch {
                    continuation.finish(throwing: error)
                }
            }
        } else {
            // Open before this returns, so an `emit` right after reaches it.
            open(conversation, number, continuation)
        }
        continuation.onTermination = { [weak self, opening] _ in
            opening?.cancel()
            self?.box.withLock { $0.streams[conversation]?[number] = nil }
        }
        return stream
    }

    private func open(_ conversation: ConversationRef, _ number: Int, _ continuation: SampleBox.Stream) {
        box.withLock { box in
            do {
                let snapshot = try box.snapshot(of: conversation)
                box.streams[conversation, default: [:]][number] = continuation
                continuation.yield(StreamMessage(id: snapshot.history.entries.last?.id.rawValue, event: .snapshot(snapshot)))
            } catch {
                continuation.finish(throwing: error)
            }
        }
    }

    /// How many streams of the conversation are open.
    func openStreams(to conversation: ConversationRef) -> Int {
        box.withLock { $0.streams[conversation]?.count ?? 0 }
    }

    /// Pushes a live layer or a session into the conversation's open streams, and keeps it, so a later read agrees.
    func emit(_ event: SessionEvent, to conversation: ConversationRef) {
        box.withLock { box in
            if case .live(let live) = event { box.state.live[conversation] = live }
            if case .session(let session) = event { box.state.store(session) }
            box.publish(event, to: conversation)
        }
    }

    /// Ends the conversation's open streams the way a lost connection does.
    func drop(_ conversation: ConversationRef) {
        let open = box.withLock { $0.streams.removeValue(forKey: conversation) } ?? [:]
        for stream in open.values { stream.finish(throwing: ServiceError.noAnswer) }
    }
}

/// Refuses the call with `code` unless the condition holds.
nonisolated func require(_ condition: Bool, else code: ApiErrorCode) throws(ServiceError) {
    if !condition { throw .refusal(code) }
}

/// The value, or a refusal with `code` when there is none.
nonisolated func require<Value>(_ value: Value?, else code: ApiErrorCode) throws(ServiceError) -> Value {
    guard let value else { throw .refusal(code) }
    return value
}
#endif
