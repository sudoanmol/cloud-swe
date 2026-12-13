#if DEBUG
import Foundation
import Synchronization

/// What an operation ID was used for, so a retry gets the first answer and a reuse is refused.
nonisolated enum SampleReceipt: Sendable {
    case created(CreateSessionRequest, SessionID)
    case message(SubmitMessageRequest, ConversationRef, OperationReceipt)
    case cancel(CancelRunRequest, ConversationRef, CancelRunResponse)
    case rewind(RewindRequest, ConversationRef, RewindReceipt)
}

/// Everything behind `SampleService`'s lock.
nonisolated struct SampleBox: Sendable {
    typealias Stream = AsyncThrowingStream<StreamMessage, any Error>.Continuation

    var state: SampleState
    var calls: [SampleCall] = []
    var queued: [SampleRoute: [SampleBehaviour]] = [:]
    var standing: [SampleRoute: SampleBehaviour] = [:]
    var receipts: [OperationID: SampleReceipt] = [:]
    var streams: [ConversationRef: [Int: Stream]] = [:]
    /// Set by `actLikeTheServer()`: new chats start with a running sandbox, and a message that starts a run gets a reply.
    var playsAgent = false
    /// The beat between the steps of the sample agent's run.
    var pace: Duration = .zero
    /// How long a steer waits before the sample's agent reads it.
    var reading: Duration = .zero
    private var serial = 0

    init(state: SampleState) {
        self.state = state
    }

    /// The time a change is stamped with: the sample clock (`Sample.now`), so tests and the gallery read the same
    /// times every run, or the real time while the sample plays the agent, so its run's clock ticks as it works.
    var now: Date { playsAgent ? Date() : state.now }

    mutating func receive(_ call: SampleCall) -> SampleBehaviour? {
        calls.append(call)
        let route = call.route
        guard var next = queued[route], !next.isEmpty else { return standing[route] }
        let behaviour = next.removeFirst()
        queued[route] = next
        return behaviour
    }

    /// A number no earlier call to this has returned.
    mutating func nextNumber() -> Int {
        serial += 1
        return serial
    }

    func publish(_ event: SessionEvent, id: String? = nil, to conversation: ConversationRef) {
        for stream in (streams[conversation] ?? [:]).values {
            stream.yield(StreamMessage(id: id, event: event))
        }
    }
}

/// A `CloudService` that answers every route from `SampleState` in memory, so screens and store tests run without a
/// network. Mutations change the state the way the server would and push the changed session into open event streams.
/// It never runs an agent: nothing happens on its own, and `emit` plays the server's side.
nonisolated final class SampleService: CloudService {
    let box: Mutex<SampleBox>
    private let sleep: @Sendable (Duration) async throws -> Void

    /// `sleep` is how a `.delay` waits; a test passes its own so nothing waits on real time.
    init(
        _ state: SampleState = .chats,
        sleep: @escaping @Sendable (Duration) async throws -> Void = { try await Task.sleep(for: $0) }
    ) {
        box = Mutex(SampleBox(state: state))
        self.sleep = sleep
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
    func holdNext(_ route: SampleRoute) -> SampleGate {
        let gate = SampleGate()
        onNext(route, .hold(gate))
        return gate
    }

    /// Records the call, lets a knob have its say, then answers under the lock.
    func answer<Value: Sendable>(
        _ call: SampleCall, _ body: (inout SampleBox) throws -> Value
    ) async throws -> Value {
        let behaviour = box.withLock { $0.receive(call) }
        var late: SampleGate?
        if case .holdAnswer(let gate) = behaviour {
            late = gate
        } else if let behaviour {
            try await behave(behaviour)
        }
        try Task.checkCancellation()
        let result: Result<Value, any Error> = box.withLock { box in
            // Answered on a copy, so a refused call changes nothing.
            var copy = box
            let result = Result { try body(&copy) }
            if case .success = result { box = copy }
            return result
        }
        try await late?.pass()
        return try result.get()
    }

    private func behave(_ behaviour: SampleBehaviour) async throws {
        switch behaviour {
        case .fail(let error): throw error
        case .hold(let gate), .holdAnswer(let gate): try await gate.pass()
        case .delay(let duration): try await sleep(duration)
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
        // Without a knob the stream is open before this returns, so an `emit` right after reaches it.
        let opening: Task<Void, Never>?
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
            opening = nil
            open(conversation, number, continuation)
        }
        continuation.onTermination = { [weak self] _ in
            opening?.cancel()
            self?.box.withLock { $0.streams[conversation]?[number] = nil }
        }
        return stream
    }

    private func open(_ conversation: ConversationRef, _ number: Int, _ continuation: SampleBox.Stream) {
        let refusal: (any Error)? = box.withLock { box in
            do {
                let snapshot = try box.snapshot(of: conversation)
                box.streams[conversation, default: [:]][number] = continuation
                continuation.yield(StreamMessage(id: snapshot.history.entries.last?.id.rawValue, event: .snapshot(snapshot)))
                return nil
            } catch {
                return error
            }
        }
        if let refusal { continuation.finish(throwing: refusal) }
    }

    /// How many streams of the conversation are open.
    func openStreams(to conversation: ConversationRef) -> Int {
        box.withLock { $0.streams[conversation]?.count ?? 0 }
    }

    /// Pushes an event into the conversation's open streams, and keeps what it says, so a later read agrees. A
    /// `snapshot` or `entries` event gets the conversation's newest entry as its SSE ID.
    func emit(_ event: SessionEvent, to conversation: ConversationRef) {
        box.withLock { box in
            let id = box.absorb(event, in: conversation)
            box.publish(event, id: id, to: conversation)
        }
    }

    /// Commits entries, replacing those with the same ID, and pushes them with the right `after`.
    func commit(_ entries: [Entry], to conversation: ConversationRef) {
        box.withLock { $0.commit(entries, to: conversation) }
    }

    /// Ends the conversation's open streams the way a lost connection does.
    func drop(_ conversation: ConversationRef) {
        let open = box.withLock { box in
            let open = box.streams[conversation].map { Array($0.values) } ?? []
            box.streams[conversation] = nil
            return open
        }
        for stream in open { stream.finish(throwing: ServiceError.noAnswer) }
    }
}

nonisolated extension SampleBox {
    mutating func commit(_ entries: [Entry], to conversation: ConversationRef) {
        let after = state.entries[conversation]?.last?.id
        let event = SessionEvent.entries(.init(after: after, entries: entries))
        let id = absorb(event, in: conversation)
        publish(event, id: id, to: conversation)
    }

    /// Keeps what an event says, and answers the SSE ID it carries.
    mutating func absorb(_ event: SessionEvent, in conversation: ConversationRef) -> String? {
        switch event {
        case .snapshot(let snapshot):
            state.store(snapshot.session)
            state.live[conversation] = snapshot.live
            merge(snapshot.history.entries, into: conversation)
        case .session(let session):
            state.store(session)
            return nil
        case .entries(let batch):
            merge(batch.entries, into: conversation)
        case .live(let live):
            state.live[conversation] = live
            return nil
        case .unknown:
            return nil
        }
        return state.entries[conversation]?.last?.id.rawValue
    }

    private mutating func merge(_ entries: [Entry], into conversation: ConversationRef) {
        var held = state.entries[conversation] ?? []
        for entry in entries {
            if let index = held.firstIndex(where: { $0.id == entry.id }) {
                held[index] = entry
            } else {
                held.append(entry)
            }
        }
        state.entries[conversation] = held
    }
}
#endif
