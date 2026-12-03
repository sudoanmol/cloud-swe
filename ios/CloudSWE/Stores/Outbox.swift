import Foundation
import Observation
import os

/// Durable outbox for the four idempotent mutations (`createSession`, `submitMessage`, `cancelRun`, `rewind`).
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

    private struct ActiveWorker {
        let id: UUID
        let task: Task<Void, Never>
    }

    private struct Waiter {
        let id: UUID
        let continuation: CheckedContinuation<OutboxAnswer, any Error>
    }

    private static let logger = Logger(subsystem: "com.anmolhurkat.CloudSWE", category: "Outbox")
    private static let recentEventsLimit = 50

    /// All mutations still waiting for a real server answer, in creation order.
    private(set) var pending: [OutboxItem] = []

    /// True after any attempt hits `ServiceError.signedOut`; cleared by `resume()`.
    private(set) var isPaused = false

    /// Recent completions and final failures, including items that finished after a restart with no caller waiting.
    private(set) var recentEvents: [OutboxEvent] = []

    @ObservationIgnored private let service: any CloudService
    @ObservationIgnored private let storage: OutboxStorage
    @ObservationIgnored private let sleep: Sleep

    @ObservationIgnored private var records: [OutboxRecord] = []
    @ObservationIgnored private var nextSequence: UInt64 = 1
    @ObservationIgnored private var waiters: [OperationID: [Waiter]] = [:]
    @ObservationIgnored private var laneWorkers: [Lane: ActiveWorker] = [:]

    init(
        service: any CloudService,
        directory: URL,
        sleep: @escaping Sleep = { try await Task.sleep(for: $0) }
    ) {
        self.service = service
        self.storage = OutboxStorage(directory: directory)
        self.sleep = sleep
        loadFromDisk()
    }

    isolated deinit {
        for worker in laneWorkers.values {
            worker.task.cancel()
        }
    }

    /// Pending session-creation requests, in creation order.
    var pendingCreations: [OutboxItem] {
        pending.filter {
            if case .createSession = $0.kind { true } else { false }
        }
    }

    /// Pending mutations for one session, in creation order.
    func pending(for session: SessionID) -> [OutboxItem] {
        pending.filter { $0.sessionID == session }
    }

    /// Pending messages targeting one conversation, in creation order.
    func pendingMessages(in conversation: ConversationRef) -> [OutboxItem] {
        pending.filter {
            if case .submitMessage(let target, _, _) = $0.kind { target == conversation } else { false }
        }
    }

    /// Loads any persisted items from disk, clears the signed-out pause, and continues draining every lane in order.
    func resume() {
        isPaused = false
        loadFromDisk()
        for index in pending.indices where pending[index].status == .paused {
            pending[index].status = .sending
        }
        for lane in Set(records.map(Self.lane(for:))) {
            ensureWorker(for: lane)
        }
    }

    /// Waits until all active lane workers finish draining or pause on sign-out.
    func waitUntilIdle() async {
        while !laneWorkers.isEmpty {
            let tasks = laneWorkers.values.map(\.task)
            for task in tasks {
                await task.value
            }
        }
    }

    @discardableResult
    func createSession(_ request: CreateSessionRequest) async throws -> CreateSessionResponse {
        let answer = try await enqueue(
            operationId: request.operationId,
            kind: .createSession,
            request: request,
            images: []
        )
        guard case .createdSession(let response) = answer else {
            preconditionFailure("Unexpected outbox answer for createSession")
        }
        return response
    }

    @discardableResult
    func send(
        _ request: SubmitMessageRequest,
        images: [OutboxImage] = [],
        to conversation: ConversationRef
    ) async throws -> OperationReceipt {
        let answer = try await enqueue(
            operationId: request.operationId,
            kind: .submitMessage(session: conversation.session, conversation: conversation.conversation),
            request: request,
            images: images
        )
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
        let answer = try await enqueue(
            operationId: request.operationId,
            kind: .cancelRun(session: conversation.session, conversation: conversation.conversation),
            request: request,
            images: []
        )
        guard case .cancelledRun(let response) = answer else {
            preconditionFailure("Unexpected outbox answer for cancelRun")
        }
        return response
    }

    @discardableResult
    func rewind(
        _ request: RewindRequest,
        in conversation: ConversationRef
    ) async throws -> RewindReceipt {
        let answer = try await enqueue(
            operationId: request.operationId,
            kind: .rewind(session: conversation.session, conversation: conversation.conversation),
            request: request,
            images: []
        )
        guard case .rewound(let receipt) = answer else {
            preconditionFailure("Unexpected outbox answer for rewind")
        }
        return receipt
    }

    // MARK: - Enqueue & Waiters

    private func enqueue<Request: Encodable>(
        operationId: OperationID,
        kind: OutboxRecord.Kind,
        request: Request,
        images: [OutboxImage]
    ) async throws -> OutboxAnswer {
        let requestBody = try JSONEncoder.cloudSWE.encode(request)

        if let existing = records.first(where: { $0.operationId == operationId }) {
            let sameImages = existing.images.map(\.id) == images.map(\.id)
            guard existing.kind == kind, existing.requestBody == requestBody, sameImages else {
                throw ServiceError.api(
                    code: .known(.operationConflict),
                    message: "That action ID was already used for something different. Start the action again.",
                    status: 409
                )
            }
            if isPaused { throw ServiceError.signedOut }
            ensureWorker(for: Self.lane(for: existing))
            return try await waitForOutcome(of: operationId)
        }

        let record = OutboxRecord(
            sequence: nextSequence,
            operationId: operationId,
            createdAt: Date(),
            kind: kind,
            requestBody: requestBody,
            images: OutboxStorage.storedImages(from: images)
        )
        let itemKind = try record.decodedItemKind()

        // Saved to disk BEFORE the first attempt.
        try storage.save(record, images: images)
        nextSequence += 1

        records.append(record)
        pending.append(
            OutboxItem(
                id: operationId,
                createdAt: record.createdAt,
                kind: itemKind,
                status: isPaused ? .paused : .sending
            )
        )

        if isPaused {
            throw ServiceError.signedOut
        }

        ensureWorker(for: Self.lane(for: record))
        return try await waitForOutcome(of: operationId)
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
        let diskRecords = storage.loadAll()
        if let maxSequence = diskRecords.map(\.sequence).max() {
            nextSequence = max(nextSequence, maxSequence + 1)
        }

        let existingIDs = Set(records.map(\.operationId))
        var added = false
        for record in diskRecords where !existingIDs.contains(record.operationId) {
            guard let itemKind = try? record.decodedItemKind() else { continue }
            records.append(record)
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
                guard let step = self?.nextStep(in: lane) else { return }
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
                        do {
                            try await sleep(delay)
                        } catch {
                            return
                        }
                        self?.markSendingIfActive(step.operationId)
                    } else if self == nil || self?.isPaused == true {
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

    private func clearWorker(for lane: Lane, id: UUID) {
        if laneWorkers[lane]?.id == id {
            laneWorkers.removeValue(forKey: lane)
        }
    }

    private func nextStep(in lane: Lane) -> OutboxStep? {
        guard !isPaused else { return nil }
        guard let record = records.first(where: { Self.lane(for: $0) == lane }) else { return nil }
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
            pauseAllForSignOut()
            return nil
        case .final(let finalError):
            finish(operationId: step.operationId, outcome: .failed(finalError))
            return nil
        case .retry:
            guard !Task.isCancelled && !isPaused else { return nil }
            failedAttempts += 1
            setStatus(.retrying(attempt: failedAttempts), for: step.operationId)
            return OutboxBackoff.delay(afterAttempt: failedAttempts)
        }
    }

    private func handleUnexpectedError(_ error: any Error, for operationId: OperationID) {
        Self.logger.error("Unexpected outbox error for \(operationId.rawValue, privacy: .public): \(error.localizedDescription, privacy: .public)")
        storage.remove(operationId: operationId)
        records.removeAll { $0.operationId == operationId }
        pending.removeAll { $0.id == operationId }

        let itemWaiters = waiters.removeValue(forKey: operationId) ?? []
        for waiter in itemWaiters {
            waiter.continuation.resume(throwing: error)
        }
    }

    // MARK: - State Transitions

    private func markImageUploaded(operationId: OperationID, index: Int, original: Bool) {
        guard let recordIndex = records.firstIndex(where: { $0.operationId == operationId }),
              records[recordIndex].images.indices.contains(index) else { return }
        if original {
            records[recordIndex].images[index].uploadedOriginal = true
        } else {
            records[recordIndex].images[index].uploadedModel = true
        }
        try? storage.update(records[recordIndex])
    }

    private func resetImageUploadFlags(for operationId: OperationID) {
        guard let recordIndex = records.firstIndex(where: { $0.operationId == operationId }) else { return }
        for index in records[recordIndex].images.indices {
            records[recordIndex].images[index].uploadedModel = false
            if records[recordIndex].images[index].originalFilename != nil {
                records[recordIndex].images[index].uploadedOriginal = false
            }
        }
        try? storage.update(records[recordIndex])
    }

    private func markSendingIfActive(_ operationId: OperationID) {
        guard !Task.isCancelled && !isPaused else { return }
        setStatus(.sending, for: operationId)
    }

    private func setStatus(_ status: OutboxItem.Status, for operationId: OperationID) {
        guard let index = pending.firstIndex(where: { $0.id == operationId }) else { return }
        pending[index].status = status
    }

    private func pauseAllForSignOut() {
        isPaused = true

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
        let sessionID = records.first { $0.operationId == operationId }?.conversation?.session
        storage.remove(operationId: operationId)
        records.removeAll { $0.operationId == operationId }
        pending.removeAll { $0.id == operationId }

        recentEvents.append(OutboxEvent(id: operationId, sessionID: sessionID, outcome: outcome))
        if recentEvents.count > Self.recentEventsLimit {
            recentEvents.removeFirst(recentEvents.count - Self.recentEventsLimit)
        }

        let itemWaiters = waiters.removeValue(forKey: operationId) ?? []
        for waiter in itemWaiters {
            switch outcome {
            case .succeeded(let answer):
                waiter.continuation.resume(returning: answer)
            case .failed(let error):
                waiter.continuation.resume(throwing: error)
            }
        }
    }
}
