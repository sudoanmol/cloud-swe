import Foundation
import Observation

/// What the server still has to hear from this phone: messages, stops, and a new chat, an edit or a "Steer now" with
/// the message that follows it. An item is on disk before its first call and leaves it only for a real answer, so a
/// kill loses nothing. Until then the same call is made again under the same operation ID, so nothing happens twice.
@Observable
final class Outbox {
    typealias Sleep = @Sendable (Duration) async throws -> Void

    private struct Waiter {
        let continuation: CheckedContinuation<OutboxItem.Answer, any Error>
        /// Told when the item's request is answered and its message goes next.
        let answered: (OutboxItem.Answer) -> Void
    }

    /// The items without a real answer yet, oldest first.
    private(set) var pending: [OutboxItem] = []
    /// The server refused the sign-in, so nothing is sent until `resume()`.
    private(set) var isPaused = false

    /// Told when the server refuses a message no caller is waiting to hear about, so it goes back to its composer.
    @ObservationIgnored var onReturned: ((OutboxReturned) -> Void)?

    @ObservationIgnored private let service: any CloudService
    @ObservationIgnored private let storage: OutboxStorage
    @ObservationIgnored private let sleep: Sleep
    /// Tests hold the disk here.
    @ObservationIgnored private let beforeWrite: @Sendable () async -> Void

    @ObservationIgnored private var waiters: [OperationID: [UUID: Waiter]] = [:]
    /// One per lane (`OutboxItem.lane`) with something to send.
    @ObservationIgnored private var workers: [String: Task<Void, Never>] = [:]
    /// Items not on disk yet. Their lanes wait.
    @ObservationIgnored private var saving: Set<OperationID> = []
    /// The newest change on disk. Each waits for the one before, off the main actor: an item's images can be tens of
    /// megabytes.
    @ObservationIgnored private var writes: Task<Void, any Error>?
    @ObservationIgnored private var isDiscarded = false

    init(
        service: any CloudService, directory: URL, sleep: @escaping Sleep = { try await Task.sleep(for: $0) },
        beforeWrite: @escaping @Sendable () async -> Void = {}
    ) {
        self.service = service
        self.sleep = sleep
        self.beforeWrite = beforeWrite
        storage = OutboxStorage(directory: directory)
        pending = storage.loadAll()
    }

    isolated deinit {
        for worker in workers.values { worker.cancel() }
    }

    func pending(for session: SessionID) -> [OutboxItem] {
        pending.filter { $0.conversation?.session == session }
    }

    /// The messages on their way to a conversation: not one whose rewind still has to make it.
    func pendingMessages(in conversation: ConversationRef) -> [OutboxItem] {
        pending.filter { $0.message != nil && $0.conversation == conversation && !$0.isGoingBack }
    }

    // MARK: Sending

    // A caller hears the item's last answer, or why it was refused. A caller that stops waiting stops nothing.

    @discardableResult
    func send(
        _ message: SubmitMessageRequest, images: [OutboxImage] = [], to conversation: ConversationRef
    ) async throws -> OperationReceipt {
        let item = OutboxItem(id: message.operationId, message: message, images: images, target: conversation)
        return try await deliverMessage(item, images: images)
    }

    /// Creates a chat, then uploads the images and sends its first message. `created` is told as soon as it exists.
    @discardableResult
    func startChat(
        _ request: CreateSessionRequest, firstMessage message: SubmitMessageRequest, images: [OutboxImage] = [],
        created: @escaping (CreateSessionResponse) -> Void = { _ in }
    ) async throws -> OperationReceipt {
        let item = OutboxItem(id: request.operationId, request: .create(request), message: message, images: images)
        return try await deliverMessage(item, images: images) { answer in
            if case .created(let response) = answer { created(response) }
        }
    }

    /// An edit: rewinds to before a message, then sends the new one to the conversation that makes. `rewound` is told
    /// in between.
    @discardableResult
    func rewind(
        _ request: RewindRequest, in conversation: ConversationRef, thenSend message: SubmitMessageRequest,
        images: [OutboxImage] = [], rewound: @escaping (RewindReceipt) -> Void = { _ in }
    ) async throws -> OperationReceipt {
        let rewind = OutboxItem.Request.rewind(request, in: conversation)
        let item = OutboxItem(id: request.operationId, request: rewind, message: message, images: images)
        return try await deliverMessage(item, images: images) { answer in
            if case .rewound(let receipt) = answer { rewound(receipt) }
        }
    }

    /// Takes a queued message back, then sends its text again as a steer. If its turn started first, nothing is sent,
    /// it runs as it was, and this returns nil. `cancelled` is told the cancel's answer either way.
    @discardableResult
    func steerNow(
        cancelling request: CancelRunRequest, queued: OperationID, in conversation: ConversationRef,
        thenSend message: SubmitMessageRequest, cancelled: @escaping (CancelRunResponse) -> Void = { _ in }
    ) async throws -> OperationReceipt? {
        let cancel = OutboxItem.Request.cancel(request, in: conversation, withdrawing: queued)
        let answer = try await deliver(OutboxItem(id: request.operationId, request: cancel, message: message)) { answer in
            if case .cancelled(let response) = answer { cancelled(response) }
        }
        if case .sent(let receipt) = answer { return receipt }
        if case .cancelled(let response) = answer { cancelled(response) }
        return nil
    }

    @discardableResult
    func cancelRun(_ request: CancelRunRequest, in conversation: ConversationRef) async throws -> CancelRunResponse {
        let cancel = OutboxItem.Request.cancel(request, in: conversation)
        guard case .cancelled(let response) = try await deliver(OutboxItem(id: request.operationId, request: cancel))
        else { preconditionFailure("A cancel got another request's answer") }
        return response
    }

    private func deliverMessage(
        _ item: OutboxItem, images: [OutboxImage], answered: @escaping (OutboxItem.Answer) -> Void = { _ in }
    ) async throws -> OperationReceipt {
        guard case .sent(let receipt) = try await deliver(item, images: images, answered: answered) else {
            preconditionFailure("A message got another request's answer")
        }
        return receipt
    }

    private func deliver(
        _ item: OutboxItem, images: [OutboxImage] = [], answered: @escaping (OutboxItem.Answer) -> Void = { _ in }
    ) async throws -> OutboxItem.Answer {
        if isDiscarded { throw ServiceError.signedOut }
        if let held = pending.first(where: { $0.id == item.id }) {
            guard held.request == item.request, held.message == item.message else {
                throw ServiceError.api(
                    code: .known(.operationConflict),
                    message: "That action ID was already used for something different. Start the action again.",
                    status: 409)
            }
        } else {
            try await add(item, images: images)
        }
        if isPaused { throw ServiceError.signedOut }

        let waiter = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if Task.isCancelled { return continuation.resume(throwing: CancellationError()) }
                waiters[item.id, default: [:]][waiter] = Waiter(continuation: continuation, answered: answered)
            }
        } onCancel: {
            Task { @MainActor in
                waiters[item.id]?.removeValue(forKey: waiter)?.continuation.resume(throwing: CancellationError())
            }
        }
    }

    /// The item joins its lane at once, so items keep the order they were made in, and goes once it is on disk.
    private func add(_ item: OutboxItem, images: [OutboxImage]) async throws {
        var item = item
        item.sequence = (pending.last?.sequence ?? 0) + 1
        pending.append(item)
        saving.insert(item.id)
        defer {
            saving.remove(item.id)
            drain(item.lane)
        }
        do {
            try await write { [storage, item] in try storage.save(item, images: images) }.value
        } catch {
            finish(item).forEach { $0.continuation.resume(throwing: error) }
            throw error
        }
    }

    // MARK: Pausing

    /// Sends what is pending, the items the last run of the app left included.
    func resume() {
        guard !isDiscarded else { return }
        isPaused = false
        for item in pending { drain(item.lane) }
    }

    /// The network is back, or the app is: what waits to try again tries now. A call on its way is left to finish.
    func retryNow() {
        guard !isPaused else { return }
        for item in pending where item.isRetrying {
            change(item.id) { $0.forgetFailures() }
            workers.removeValue(forKey: item.lane)?.cancel()
            drain(item.lane)
        }
    }

    private func pause() {
        isPaused = true
        for worker in workers.values { worker.cancel() }
        workers = [:]
        for item in pending { change(item.id) { $0.forgetFailures() } }
        let waiting = waiters.values.flatMap(\.values)
        waiters = [:]
        for waiter in waiting { waiter.continuation.resume(throwing: ServiceError.signedOut) }
    }

    /// The person signed out: what is unsent goes, and nothing more is taken, so no message of theirs is sent under
    /// the next account.
    func discardAll() {
        isDiscarded = true
        pause()
        pending = []
        storage.removeAll()
        // Again after a write on its way, which would leave its item behind.
        write { [storage] in storage.removeAll() }
    }

    /// Until nothing is being sent or written, for tests.
    func waitUntilIdle() async {
        repeat {
            for worker in workers.values { await worker.value }
            _ = await writes?.result
            await Task.yield()
        } while !workers.isEmpty || !saving.isEmpty
    }

    // MARK: Lanes

    /// Sends a lane's items one after another, until it is empty.
    private func drain(_ lane: String) {
        guard !isPaused, workers[lane] == nil else { return }
        // `self` is never held across an `await`, so dropping the outbox stops its workers.
        workers[lane] = Task { [weak self, service, storage, sleep] in
            while !Task.isCancelled {
                // The last answer is on disk first, so a relaunch never makes a call that was already answered.
                let written = self?.writes
                _ = await written?.result
                guard !Task.isCancelled, let item = self?.next(in: lane) else { break }
                do {
                    let progress = try await item.proceed(service: service, storage: storage)
                    self?.note(progress, of: item)
                } catch {
                    guard let delay = self?.settle(error, of: item) else { continue }
                    try? await sleep(delay)
                    if !Task.isCancelled { self?.change(item.id) { $0.isRetrying = false } }
                }
            }
            if !Task.isCancelled { self?.workers[lane] = nil }
        }
    }

    private func next(in lane: String) -> OutboxItem? {
        guard let item = pending.first(where: { $0.lane == lane }), !saving.contains(item.id) else { return nil }
        return item
    }

    private func note(_ progress: OutboxItem.Progress, of item: OutboxItem) {
        switch progress {
        case .uploaded(let index):
            change(item.id, onDisk: true) { item in
                item.uploads[index].isDone = true
                item.forgetFailures()
            }
        case .answered(let answer, message: let target?):
            change(item.id, onDisk: true) { item in
                item.target = target
                item.forgetFailures()
            }
            for waiter in waiters[item.id, default: [:]].values { waiter.answered(answer) }
            drain(target.session.rawValue)
        case .answered(let answer, message: nil):
            write { [storage] in storage.remove(item.id) }
            finish(item).forEach { $0.continuation.resume(returning: answer) }
        }
    }

    /// What a failed call means for its item. Returns the wait before it is made again, or nil when there is none.
    private func settle(_ error: any Error, of item: OutboxItem) -> Duration? {
        let error = error is CancellationError ? .noAnswer : ServiceError(thrown: error)
        if error == .signedOut {
            pause()
        } else if error.code == .attachmentNotFound, item.uploadedImages > 0, !item.hasUploadedAgain {
            // The server keeps only so many images no message has used yet, and dropped one of these.
            change(item.id, onDisk: true) { item in
                item.hasUploadedAgain = true
                for index in item.uploads.indices { item.uploads[index].isDone = false }
            }
        } else if !error.isUnanswered {
            refuse(item, because: error)
        } else if !Task.isCancelled {
            change(item.id) { item in
                item.failures += 1
                item.isRetrying = true
            }
            return retryDelay(afterAttempt: item.failures)
        }
        return nil
    }

    /// The server kept nothing of a refused call, so the same one after a relaunch could still run: no one hears of
    /// the refusal until the item is off the disk.
    private func refuse(_ item: OutboxItem, because error: ServiceError) {
        let waiting = finish(item)
        write { [storage, weak self] in
            let images = waiting.isEmpty ? await storage.images(of: item) : []
            storage.remove(item.id)
            await self?.tell(waiting, of: error, refusing: item, images: images)
        }
    }

    private func tell(
        _ waiting: [Waiter], of error: ServiceError, refusing item: OutboxItem, images: [OutboxImage]
    ) {
        for waiter in waiting { waiter.continuation.resume(throwing: error) }
        // A refused "Steer now" took nothing back, so its message still waits in the chat.
        let stillWaits = item.withdrawing != nil && item.target == nil
        guard waiting.isEmpty, !isDiscarded, !stillWaits, let message = item.message,
            let session = item.conversation?.session
        else { return }
        onReturned?(OutboxReturned(session: session, message: message, images: images, error: error))
    }

    /// Takes the item out, and returns who waits for it.
    private func finish(_ item: OutboxItem) -> [Waiter] {
        pending.removeAll { $0.id == item.id }
        return waiters.removeValue(forKey: item.id).map { Array($0.values) } ?? []
    }

    private func change(_ id: OperationID, onDisk: Bool = false, _ edit: (inout OutboxItem) -> Void) {
        guard let index = pending.firstIndex(where: { $0.id == id }) else { return }
        edit(&pending[index])
        if onDisk { write { [storage, item = pending[index]] in storage.update(item) } }
    }

    @discardableResult
    private func write(_ change: @escaping @Sendable () async throws -> Void) -> Task<Void, any Error> {
        let task = Task.detached { [writes, beforeWrite] in
            _ = await writes?.result
            await beforeWrite()
            try await change()
        }
        writes = task
        return task
    }
}
