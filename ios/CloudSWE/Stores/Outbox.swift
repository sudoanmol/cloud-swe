import Foundation
import Observation
import os

/// Durable outbox for the idempotent mutations (`createSession`, `submitMessage`, `cancelRun`), for a new chat's
/// creation together with its first message (`startChat`), for an edit's rewind together with its new message
/// (`rewind(_:in:thenSend:)`), and for a queued message's cancel together with its steer (`steerNow`). Each pair is
/// one item, so a kill between the two never leaves an empty chat, a cut conversation, or a withdrawn message,
/// without its message.
///
/// Every item is written to disk before its first network attempt and removed only when the server returns a real
/// answer (success or a final API refusal). Requests with no answer or a retryable 503 unconfirmed code are retried
/// with the exact same operation ID and body until resolved, including across app restarts.
@Observable
final class Outbox {
    typealias Sleep = @Sendable (Duration) async throws -> Void

    private enum Lane: Hashable {
        case creation(OperationID)
        case session(SessionID)
    }

    enum State: Equatable, Sendable {
        case active
        /// Token rejected (401): workers stopped, items kept on disk until `resume()`.
        case paused
        /// Explicit sign-out: terminal, items dropped and no further requests accepted.
        case discarded
    }

    private struct ActiveWorker {
        enum Phase {
            case running
            case backingOff
        }

        let id: UUID
        let task: Task<Void, Never>
        var phase: Phase = .running
    }

    private struct Waiter {
        let id: UUID
        let continuation: CheckedContinuation<OutboxAnswer, any Error>
    }

    private static let logger = Logger(subsystem: "com.anmolhurkat.CloudSWE", category: "Outbox")
    private static let recentEventsLimit = 50

    /// All mutations still waiting for a real server answer, in creation order.
    private(set) var pending: [OutboxItem] = []

    /// Lifecycle of this outbox: `.active`, `.paused` (after 401), or terminal `.discarded` (explicit sign-out).
    private(set) var state: State = .active

    /// True after any attempt hits `ServiceError.signedOut` or after `discardAll()`; cleared by `resume()` when paused.
    var isPaused: Bool { state != .active }

    /// Recent completions and final failures, including items that finished after a restart with no caller waiting.
    private(set) var recentEvents: [OutboxEvent] = []

    /// How many of a pending message's images have their model copy on the server, by the item's ID.
    private(set) var uploadedImages: [OperationID: Int] = [:]

    @ObservationIgnored private let service: any CloudService
    @ObservationIgnored private let storage: OutboxStorage
    @ObservationIgnored private let sleep: Sleep

    @ObservationIgnored private var records: [OutboxRecord] = []
    @ObservationIgnored private var nextSequence: UInt64 = 1
    @ObservationIgnored private var waiters: [OperationID: [Waiter]] = [:]
    @ObservationIgnored private var laneWorkers: [Lane: ActiveWorker] = [:]
    /// Items in their lane but still being written to disk; nothing is sent until they are.
    @ObservationIgnored private var saves: [OperationID: Task<(any Error)?, Never>] = [:]
    /// Follow-up messages whose caller is still in `startChat` or `rewind(_:in:thenSend:)`, between waits, by count.
    @ObservationIgnored private var expecting: [OperationID: Int] = [:]
    /// Refused items on their way off the disk. No one hears a refusal, and no message goes back to its composer,
    /// until its item can't be loaded again: the server kept nothing of a refused request, so the same ID sent after a
    /// relaunch could still run.
    @ObservationIgnored private var retiring: [OperationID: Task<Void, Never>] = [:]
    /// The newest save, update or removal of an item on disk. Each waits for the one before, so they land in the
    /// order they were asked for, off the main actor: a save writes, and a removal deletes, up to five images of tens
    /// of megabytes. A save is in the same line as the rest, so an ID used again is never deleted by the removal of
    /// the item that had it before.
    @ObservationIgnored private var writes: Task<Void, Never>?
    /// Awaited before each disk change. Tests hold the disk here; the app passes nothing.
    @ObservationIgnored private let beforeWrite: @Sendable () async -> Void
    /// Told when the server refuses a message for good and no caller is waiting to hear it, such as one sent again
    /// after a relaunch, so its text and images go back to its chat's composer.
    @ObservationIgnored var onReturned: ((OutboxReturned) -> Void)?

    init(
        service: any CloudService,
        directory: URL,
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) },
        beforeWrite: @escaping @Sendable () async -> Void = {}
    ) {
        self.service = service
        self.storage = OutboxStorage(directory: directory)
        self.sleep = sleep
        self.beforeWrite = beforeWrite
        loadFromDisk()
    }

    isolated deinit {
        for worker in laneWorkers.values {
            worker.task.cancel()
        }
    }

    /// Pending mutations for one session, in creation order.
    func pending(for session: SessionID) -> [OutboxItem] {
        pending.filter { $0.sessionID == session }
    }

    /// Pending messages targeting one conversation, in creation order: a started chat's first message counts once its
    /// session exists, and an edited message once its rewind made the conversation.
    func pendingMessages(in conversation: ConversationRef) -> [OutboxItem] {
        pending.filter {
            switch $0.kind {
            case .submitMessage(let target, _, _): target == conversation
            case .startChat(_, _, _, let created): created == conversation
            case .rewind(_, _, _, _, let rewound): rewound == conversation
            case .steerNow(let target, _, _, _, _): target == conversation
            case .createSession, .cancelRun: false
            }
        }
    }

    /// Clears the signed-out pause and continues draining every lane in order, the items loaded from disk at `init`
    /// included.
    func resume() {
        guard state != .discarded else { return }
        state = .active
        for index in pending.indices where pending[index].status == .paused {
            pending[index].status = .sending
        }
        for lane in Set(records.map(Self.lane(for:))) {
            ensureWorker(for: lane)
        }
    }

    /// The network is back or the app came to the foreground: every item waiting out its backoff is tried again now,
    /// with the same operation ID and body. A request already in flight is left to finish, so nothing goes twice.
    func retryNow() {
        guard state == .active else { return }
        for (lane, worker) in laneWorkers where worker.phase == .backingOff {
            worker.task.cancel()
            laneWorkers[lane] = nil
            ensureWorker(for: lane)
        }
        // Only an item in its backoff is retrying, and every one of those was just woken.
        for index in pending.indices where pending[index].status != .sending && pending[index].status != .paused {
            pending[index].status = .sending
        }
    }

    /// The person signed out on purpose: everything unsent is dropped, not paused. Every lane worker stops, the items
    /// and their files go, and everyone waiting hears `.signedOut`. The outbox stays discarded, so nothing more is sent
    /// from it, even under the next account's token; the next sign-in makes a new one. A later request is refused
    /// without being saved, so it can't wait on disk for the next account's outbox either.
    func discardAll() {
        pauseAll(transitioningTo: .discarded)
        for record in records {
            remove(record.operationId)
        }
        records.removeAll()
        pending.removeAll()
        uploadedImages.removeAll()
        recentEvents.removeAll()
    }

    /// Waits until every item is saved, all active lane workers finish draining or pause on sign-out, refused
    /// messages are handed back, and every change has reached the disk.
    func waitUntilIdle() async {
        while !laneWorkers.isEmpty || !saves.isEmpty || !retiring.isEmpty {
            for save in Array(saves.values) {
                _ = await save.value
            }
            for task in laneWorkers.values.map(\.task) + Array(retiring.values) {
                await task.value
            }
        }
        await writes?.value
    }

    @discardableResult
    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        let body = try JSONEncoder.cloudSWE.encode(request)
        let answer = try await enqueue(
            operationId: request.operationId,
            payload: .createSession(requestBody: body),
            images: []
        )
        guard case .createdSession(let response) = answer else {
            preconditionFailure("Unexpected outbox answer for createSession")
        }
        return response
    }

    /// Creates a chat and sends its first message, as one item that survives a restart in between: the creation is
    /// repeated with its operation ID and body as first sent until it is answered, then the message's images are
    /// uploaded and the message is sent under its own operation ID. `created` is told the new session as soon as it
    /// exists, before the message is answered. A final refusal of the creation fails the message too.
    @discardableResult
    func startChat(
        _ request: CreateSessionRequest,
        firstMessage message: SubmitMessageRequest,
        images: [OutboxImage] = [],
        created: (CreateSessionResponse) -> Void = { _ in }
    ) async throws -> OperationReceipt {
        expect(message.operationId)
        defer { stopExpecting(message.operationId) }
        let payload = OutboxRecord.Payload.startChat(
            OutboxRecord.StartChat(
                requestBody: try JSONEncoder.cloudSWE.encode(request),
                messageId: message.operationId,
                messageBody: try JSONEncoder.cloudSWE.encode(message),
                images: OutboxStorage.storedImages(from: images)
            ))
        let creation = try await enqueue(operationId: request.operationId, payload: payload, images: images)
        guard case .createdSession(let response) = creation else {
            preconditionFailure("Unexpected outbox answer for a chat's creation")
        }
        created(response)
        guard case .submittedMessage(let receipt) = try await outcome(of: message.operationId) else {
            preconditionFailure("Unexpected outbox answer for a chat's first message")
        }
        return receipt
    }

    @discardableResult
    func send(
        _ request: SubmitMessageRequest,
        images: [OutboxImage] = [],
        to conversation: ConversationRef
    ) async throws -> OperationReceipt {
        let payload = OutboxRecord.Payload.submitMessage(
            conversation: conversation,
            requestBody: try JSONEncoder.cloudSWE.encode(request),
            images: OutboxStorage.storedImages(from: images)
        )
        let answer = try await enqueue(operationId: request.operationId, payload: payload, images: images)
        guard case .submittedMessage(let receipt) = answer else {
            preconditionFailure("Unexpected outbox answer for submitMessage")
        }
        return receipt
    }

    @discardableResult
    func cancelRun(
        _ request: CancelRunRequest,
        in conversation: ConversationRef
    ) async throws -> CancelRunResponse {
        let payload = OutboxRecord.Payload.cancelRun(
            conversation: conversation, requestBody: try JSONEncoder.cloudSWE.encode(request))
        let answer = try await enqueue(operationId: request.operationId, payload: payload, images: [])
        guard case .cancelledRun(let response) = answer else {
            preconditionFailure("Unexpected outbox answer for cancelRun")
        }
        return response
    }

    /// An edit: rewinds before a message, then sends the edited message to the conversation the rewind makes, as one
    /// item that survives a restart in between. The rewind is repeated with its operation ID until answered; then the
    /// message's images are uploaded and the message is sent under its own operation ID, made once and saved with the
    /// rewind. `rewound` is told the receipt as soon as the rewind is answered, before the message is. A final
    /// refusal of the rewind fails the message too.
    @discardableResult
    func rewind(
        _ request: RewindRequest,
        in conversation: ConversationRef,
        thenSend message: SubmitMessageRequest,
        images: [OutboxImage] = [],
        rewound: (RewindReceipt) -> Void = { _ in }
    ) async throws -> OperationReceipt {
        expect(message.operationId)
        defer { stopExpecting(message.operationId) }
        let payload = OutboxRecord.Payload.rewind(
            OutboxRecord.Rewind(
                conversation: conversation,
                requestBody: try JSONEncoder.cloudSWE.encode(request),
                messageId: message.operationId,
                messageBody: try JSONEncoder.cloudSWE.encode(message),
                images: OutboxStorage.storedImages(from: images)
            ))
        let answer = try await enqueue(operationId: request.operationId, payload: payload, images: images)
        guard case .rewound(let receipt) = answer else {
            preconditionFailure("Unexpected outbox answer for rewind")
        }
        rewound(receipt)
        guard case .submittedMessage(let sent) = try await outcome(of: message.operationId) else {
            preconditionFailure("Unexpected outbox answer for an edited message")
        }
        return sent
    }

    /// "Steer now" on a queued message: cancels its run, then sends its text again as a steer, as one item that
    /// survives a restart in between. The cancel is repeated with its operation ID until answered; the steer is sent
    /// under its own operation ID, made once and saved with the cancel, and only if the cancel gave back the queued
    /// message (`queued`). If that message's turn started first, nothing is sent and this returns nil: the message
    /// runs as it was. `cancelled` is told the cancel's answer as soon as it comes. A final refusal of the cancel
    /// fails the steer too.
    @discardableResult
    func steerNow(
        cancelling cancel: CancelRunRequest,
        queued: OperationID,
        in conversation: ConversationRef,
        thenSend message: SubmitMessageRequest,
        cancelled: (CancelRunResponse) -> Void = { _ in }
    ) async throws -> OperationReceipt? {
        expect(message.operationId)
        defer { stopExpecting(message.operationId) }
        let payload = OutboxRecord.Payload.steerNow(
            OutboxRecord.SteerNow(
                conversation: conversation,
                requestBody: try JSONEncoder.cloudSWE.encode(cancel),
                queued: queued,
                messageId: message.operationId,
                messageBody: try JSONEncoder.cloudSWE.encode(message)
            ))
        let answer = try await enqueue(operationId: cancel.operationId, payload: payload, images: [])
        guard case .cancelledRun(let response) = answer else {
            preconditionFailure("Unexpected outbox answer for a steer's cancel")
        }
        cancelled(response)
        guard response.restoredMessages.contains(where: { $0.operationId == queued }) else { return nil }
        guard case .submittedMessage(let sent) = try await outcome(of: message.operationId) else {
            preconditionFailure("Unexpected outbox answer for a steer")
        }
        return sent
    }

    private func expect(_ message: OperationID) {
        expecting[message, default: 0] += 1
    }

    private func stopExpecting(_ message: OperationID) {
        let count = (expecting[message] ?? 1) - 1
        expecting[message] = count > 0 ? count : nil
    }

    // MARK: - Enqueue & Waiters

    private func enqueue(
        operationId: OperationID,
        payload: OutboxRecord.Payload,
        images: [OutboxImage]
    ) async throws -> OutboxAnswer {
        // An ID whose refused item is still leaving the disk: that refusal is told first, so it reaches only those who
        // waited for it, and this one starts clean.
        await retiring[operationId]?.value
        if state == .discarded { throw ServiceError.signedOut }

        if let existing = records.first(where: { $0.operationId == operationId }) {
            guard existing.payload.matchesIntent(of: payload) else {
                throw ServiceError.api(
                    code: .known(.operationConflict),
                    message: "That action ID was already used for something different. Start the action again.",
                    status: 409
                )
            }
            if state != .active { throw ServiceError.signedOut }
            ensureWorker(for: Self.lane(for: existing))
            return try await waitForOutcome(of: operationId)
        }

        let record = OutboxRecord(
            sequence: nextSequence,
            operationId: operationId,
            createdAt: Date(),
            payload: payload
        )
        let itemKind = try record.decodedItemKind()
        nextSequence += 1

        // In its lane at once, so items keep the order they were made in, and shown as sending. It is saved to disk
        // off the main actor, and its lane sends nothing from it until that is done.
        records.append(record)
        pending.append(
            OutboxItem(
                id: operationId,
                createdAt: record.createdAt,
                kind: itemKind,
                status: state == .active ? .sending : .paused
            )
        )
        let storage = self.storage
        let save = write { () async -> (any Error)? in
            do {
                try await storage.save(record, images: images)
                return nil
            } catch {
                return error
            }
        }
        saves[operationId] = save
        let failure = await save.value
        saves[operationId] = nil
        if let failure {
            drop(record, because: ServiceError(thrown: failure))
            throw failure
        }

        switch state {
        case .discarded:
            // Signed out while it was being written: `discardAll` couldn't remove what wasn't there yet.
            remove(operationId)
            throw ServiceError.signedOut
        case .paused:
            throw ServiceError.signedOut
        case .active:
            break
        }

        ensureWorker(for: Self.lane(for: record))
        return try await waitForOutcome(of: operationId)
    }

    /// Waits for a follow-up message (a started chat's first, an edit's, a steer-now's). It may have been answered
    /// already, between the first request's answer reaching the caller and this call, so a finished one is read from
    /// `recentEvents`.
    private func outcome(of message: OperationID) async throws -> OutboxAnswer {
        let pendingHere = records.contains { $0.followUpId == message }
        if !pendingHere, let event = recentEvents.last(where: { $0.id == message }) {
            switch event.outcome {
            case .succeeded(let answer): return answer
            case .failed(let error): throw error
            }
        }
        // A sign-out may have paused the outbox before this wait began; its waiters were already told, so this one
        // would never be.
        if state != .active { throw ServiceError.signedOut }
        return try await waitForOutcome(of: message)
    }

    private func waitForOutcome(of operationId: OperationID) async throws -> OutboxAnswer {
        let waiterID = UUID()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                if Task.isCancelled {
                    continuation.resume(throwing: CancellationError())
                    return
                }
                waiters[operationId, default: []].append(Waiter(id: waiterID, continuation: continuation))
            }
        } onCancel: {
            Task { @MainActor in
                self.cancelWaiter(waiterID, for: operationId)
            }
        }
    }

    private func cancelWaiter(_ waiterID: UUID, for operationId: OperationID) {
        guard var list = waiters[operationId],
              let index = list.firstIndex(where: { $0.id == waiterID }) else { return }
        let waiter = list.remove(at: index)
        if list.isEmpty {
            waiters.removeValue(forKey: operationId)
        } else {
            waiters[operationId] = list
        }
        waiter.continuation.resume(throwing: CancellationError())
    }

    // MARK: - Disk Loading

    private func loadFromDisk() {
        let diskRecords = storage.loadAll(saving: Set(saves.keys))
        if let maxSequence = diskRecords.map(\.sequence).max() {
            nextSequence = max(nextSequence, maxSequence + 1)
        }

        let existingIDs = Set(records.map(\.operationId)).union(retiring.keys)
        var added = false
        for record in diskRecords where !existingIDs.contains(record.operationId) {
            guard let itemKind = try? record.decodedItemKind() else { continue }
            records.append(record)
            if !record.images.isEmpty { noteUploads(record) }
            pending.append(
                OutboxItem(
                    id: record.operationId,
                    createdAt: record.createdAt,
                    kind: itemKind,
                    status: isPaused ? .paused : .sending
                )
            )
            added = true
        }

        if added {
            records.sort { $0.sequence < $1.sequence }
            let order = Dictionary(uniqueKeysWithValues: records.enumerated().map { ($0.element.operationId, $0.offset) })
            pending.sort { (order[$0.id] ?? Int.max) < (order[$1.id] ?? Int.max) }
        }
    }

    // MARK: - Lane Workers & Delivery

    private static func lane(for record: OutboxRecord) -> Lane {
        if let session = record.conversation?.session {
            .session(session)
        } else {
            .creation(record.operationId)
        }
    }

    private func ensureWorker(for lane: Lane) {
        guard !isPaused, laneWorkers[lane] == nil else { return }
        let workerID = UUID()
        let service = self.service
        let storage = self.storage
        let sleep = self.sleep

        // Never strongly retain `self` across an `await`, so dropping `Outbox` runs `deinit` and cancels workers.
        let task = Task { [weak self] in
            defer { self?.clearWorker(for: lane, id: workerID) }

            var currentOp: OperationID?
            var failedAttempts = 0
            var retriedAfterEviction = false

            while !Task.isCancelled {
                // What the last answer changed is on disk before the next request goes, so a relaunch never repeats a
                // request that was already answered, such as a chat's creation before its first message.
                let written = self?.writes
                await written?.value
                guard !Task.isCancelled, let step = self?.nextStep(in: lane) else { return }
                if currentOp != step.operationId {
                    currentOp = step.operationId
                    failedAttempts = 0
                    retriedAfterEviction = false
                }

                do {
                    let progress = try await step.run(service: service, storage: storage)
                    guard let self else { return }
                    switch progress {
                    case .uploadedImage(let index, let original):
                        self.markImageUploaded(operationId: step.operationId, index: index, original: original)
                        failedAttempts = 0
                    case .answered(let answer, let target):
                        self.markAnswered(operationId: step.operationId, answer, followUpTo: target)
                        failedAttempts = 0
                    case .finished(let answer):
                        self.finish(operationId: step.operationId, outcome: .succeeded(answer))
                    }
                } catch is CancellationError {
                    return
                } catch let error as ServiceError {
                    let retryDelay: Duration? = self?.handleServiceError(
                        error,
                        step: step,
                        failedAttempts: &failedAttempts,
                        retriedAfterEviction: &retriedAfterEviction
                    )
                    if let delay = retryDelay {
                        self?.setWorkerPhase(.backingOff, lane: lane, id: workerID)
                        do {
                            try await sleep(delay)
                        } catch {
                            return
                        }
                        self?.setWorkerPhase(.running, lane: lane, id: workerID)
                        self?.markSendingIfActive(step.operationId)
                    } else if self == nil || self?.state != .active {
                        return
                    }
                } catch {
                    self?.handleUnexpectedError(error, for: step.operationId)
                    if self == nil { return }
                }
            }
        }
        laneWorkers[lane] = ActiveWorker(id: workerID, task: task)
    }

    private func setWorkerPhase(_ phase: ActiveWorker.Phase, lane: Lane, id: UUID) {
        if laneWorkers[lane]?.id == id { laneWorkers[lane]?.phase = phase }
    }

    private func clearWorker(for lane: Lane, id: UUID) {
        if laneWorkers[lane]?.id == id {
            laneWorkers.removeValue(forKey: lane)
        }
    }

    private func nextStep(in lane: Lane) -> OutboxStep? {
        guard state == .active else { return nil }
        guard let record = records.first(where: { Self.lane(for: $0) == lane }),
            saves[record.operationId] == nil
        else { return nil }
        do {
            return try OutboxStep.next(for: record)
        } catch {
            handleUnexpectedError(error, for: record.operationId)
            return nextStep(in: lane)
        }
    }

    /// Synchronously handles a `ServiceError` on the main actor; returns the backoff delay when a retry should wait.
    private func handleServiceError(
        _ error: ServiceError,
        step: OutboxStep,
        failedAttempts: inout Int,
        retriedAfterEviction: inout Bool
    ) -> Duration? {
        // If an earlier upload was evicted by the server's unsent-upload cap, re-upload once with the same bytes.
        if case .api(let code, _, _) = error,
           code.known == .attachmentNotFound,
           step.skippedAnyUpload,
           !retriedAfterEviction
        {
            retriedAfterEviction = true
            resetImageUploadFlags(for: step.operationId)
            return nil
        }

        switch OutboxRetryPolicy.classify(error) {
        case .signedOut:
            pauseAll(transitioningTo: .paused)
            return nil
        case .final(let finalError):
            finish(operationId: step.operationId, outcome: .failed(finalError))
            return nil
        case .retry:
            guard !Task.isCancelled && state == .active else { return nil }
            failedAttempts += 1
            setStatus(.retrying(attempt: failedAttempts), for: step.operationId)
            return retryDelay(afterAttempt: failedAttempts - 1)
        }
    }

    /// Drops an item that can't go on (an unreadable image file, an undecodable record) and answers everyone waiting
    /// on it the way `finish` does, so a started chat's first-message waiter hears too.
    private func handleUnexpectedError(_ error: any Error, for operationId: OperationID) {
        Self.logger.error("Unexpected outbox error for \(operationId.rawValue, privacy: .public): \(error.localizedDescription, privacy: .public)")
        finish(operationId: operationId, outcome: .failed(ServiceError(thrown: error)))
    }

    // MARK: - State Transitions

    private func markImageUploaded(operationId: OperationID, index: Int, original: Bool) {
        guard let recordIndex = records.firstIndex(where: { $0.operationId == operationId }),
              records[recordIndex].images.indices.contains(index) else { return }
        if original {
            records[recordIndex].images[index].original?.uploaded = true
        } else {
            records[recordIndex].images[index].model.uploaded = true
        }
        noteUploads(records[recordIndex])
        update(records[recordIndex])
    }

    /// The record's own request was answered (a chat created, a rewind done, a queued message withdrawn): its
    /// follow-up message goes next, to `target`, in that session's lane, where any later message to the chat waits
    /// behind it. The target is saved with the record, so a relaunch sends the message without repeating the request.
    /// Whoever waits for the request hears now.
    private func markAnswered(operationId: OperationID, _ answer: OutboxAnswer, followUpTo target: ConversationRef) {
        guard let recordIndex = records.firstIndex(where: { $0.operationId == operationId }),
            records[recordIndex].advanceFollowUp(to: target)
        else { return }
        // A kill before this lands repeats the request on relaunch, under its own ID, which answers it again.
        update(records[recordIndex])
        if let index = pending.firstIndex(where: { $0.id == operationId }),
            let kind = try? records[recordIndex].decodedItemKind()
        {
            pending[index] = OutboxItem(id: operationId, createdAt: pending[index].createdAt, kind: kind, status: .sending)
        }

        record(OutboxEvent(id: operationId, sessionID: target.session, outcome: .succeeded(answer)))
        for waiter in waiters.removeValue(forKey: operationId) ?? [] {
            waiter.continuation.resume(returning: answer)
        }
        ensureWorker(for: .session(target.session))
    }

    private func resetImageUploadFlags(for operationId: OperationID) {
        guard let recordIndex = records.firstIndex(where: { $0.operationId == operationId }) else { return }
        for index in records[recordIndex].images.indices {
            records[recordIndex].images[index].model.uploaded = false
            records[recordIndex].images[index].original?.uploaded = false
        }
        noteUploads(records[recordIndex])
        update(records[recordIndex])
    }

    private func markSendingIfActive(_ operationId: OperationID) {
        guard !Task.isCancelled && state == .active else { return }
        setStatus(.sending, for: operationId)
    }

    private func setStatus(_ status: OutboxItem.Status, for operationId: OperationID) {
        guard let index = pending.firstIndex(where: { $0.id == operationId }) else { return }
        pending[index].status = status
    }

    private func noteUploads(_ record: OutboxRecord) {
        let count = record.images.count { $0.model.uploaded }
        if uploadedImages[record.operationId] != count { uploadedImages[record.operationId] = count }
    }

    private func record(_ event: OutboxEvent) {
        recentEvents.append(event)
        if recentEvents.count > Self.recentEventsLimit {
            recentEvents.removeFirst(recentEvents.count - Self.recentEventsLimit)
        }
    }

    private func pauseAll(transitioningTo next: State) {
        if state != .discarded { state = next }

        let active = laneWorkers
        laneWorkers.removeAll()
        for worker in active.values {
            worker.task.cancel()
        }

        for index in pending.indices {
            pending[index].status = .paused
        }

        let allWaiters = waiters.values.flatMap { $0 }
        waiters.removeAll()
        for waiter in allWaiters {
            waiter.continuation.resume(throwing: ServiceError.signedOut)
        }
    }

    private func finish(operationId: OperationID, outcome: OutboxOutcome) {
        let finished = records.first { $0.operationId == operationId }
        let sessionID = finished?.conversation?.session
        records.removeAll { $0.operationId == operationId }
        pending.removeAll { $0.id == operationId }
        uploadedImages[operationId] = nil

        // A started chat, an edit or a steer-now: once its request is answered, the item's answer is the message's. A
        // refused request fails both, and a cancel that withdrew nothing answers both with itself.
        var answered = [operationId]
        if let finished, let followUpId = finished.followUpId {
            answered = finished.isFollowUpPhase ? [followUpId] : [operationId, followUpId]
        }

        guard case .failed(let error) = outcome else {
            // The server holds this answer under the item's ID, so a relaunch that sends it again gets the same one.
            remove(operationId)
            return publish(outcome, to: answered, in: sessionID)
        }

        // A refused message no one is waiting to hear goes back to its chat, with its images read off the disk before
        // its files go.
        var unheard: (session: SessionID, message: SubmitMessageRequest)?
        if let finished, let message = Self.message(of: finished),
            waiters[message.message.operationId]?.isEmpty != false, expecting[message.message.operationId] == nil
        {
            unheard = message
        }
        let storage = self.storage
        let returned = unheard
        let removal = write { () async -> [OutboxImage] in
            var images: [OutboxImage] = []
            if let finished, returned != nil { images = await storage.readImages(of: finished) ?? [] }
            storage.remove(operationId: operationId)
            return images
        }
        retiring[operationId] = Task { [weak self] in
            let images = await removal.value
            guard let self else { return }
            self.retiring[operationId] = nil
            guard self.state != .discarded else { return }
            self.publish(outcome, to: answered, in: sessionID)
            if let returned {
                self.onReturned?(
                    OutboxReturned(session: returned.session, message: returned.message, images: images, error: error))
            }
        }
    }

    /// Records the outcome and tells everyone waiting on it.
    private func publish(_ outcome: OutboxOutcome, to answered: [OperationID], in session: SessionID?) {
        for id in answered {
            record(OutboxEvent(id: id, sessionID: session, outcome: outcome))
        }
        for waiter in answered.flatMap({ waiters.removeValue(forKey: $0) ?? [] }) {
            switch outcome {
            case .succeeded(let answer):
                waiter.continuation.resume(returning: answer)
            case .failed(let error):
                waiter.continuation.resume(throwing: error)
            }
        }
    }

    /// The message a record carries and the chat it belongs to: a message, or a follow-up whose chat exists. A new
    /// chat refused before it was created has none, and neither has a steer whose queued message wasn't withdrawn.
    private static func message(of record: OutboxRecord) -> (session: SessionID, message: SubmitMessageRequest)? {
        switch try? record.decodedItemKind() {
        case .submitMessage(let conversation, let message, _): (conversation.session, message)
        case .startChat(_, let message, _, let created?): (created.session, message)
        case .rewind(let conversation, _, let message, _, _): (conversation.session, message)
        case .steerNow(let conversation, _, _, let message, true): (conversation.session, message)
        case .startChat, .createSession, .cancelRun, .steerNow, nil: nil
        }
    }

    // MARK: - Disk Writes

    private func update(_ record: OutboxRecord) {
        let storage = self.storage
        write { storage.update(record) }
    }

    private func remove(_ operationId: OperationID) {
        let storage = self.storage
        write { storage.remove(operationId: operationId) }
    }

    /// Puts a disk change at the end of the line and returns what it will answer.
    @discardableResult
    private func write<Answer: Sendable>(_ change: @escaping @Sendable () async -> Answer) -> Task<Answer, Never> {
        let previous = writes
        let beforeWrite = self.beforeWrite
        let task = Task.detached {
            await previous?.value
            await beforeWrite()
            return await change()
        }
        writes = Task.detached { _ = await task.value }
        return task
    }

    /// An item that couldn't be saved leaves its lane; anyone waiting on it hears why, and its lane goes on.
    private func drop(_ record: OutboxRecord, because error: ServiceError) {
        records.removeAll { $0.operationId == record.operationId }
        pending.removeAll { $0.id == record.operationId }
        let ids = [record.operationId] + (record.followUpId.map { [$0] } ?? [])
        for waiter in ids.flatMap({ waiters.removeValue(forKey: $0) ?? [] }) {
            waiter.continuation.resume(throwing: error)
        }
        ensureWorker(for: Self.lane(for: record))
    }
}
