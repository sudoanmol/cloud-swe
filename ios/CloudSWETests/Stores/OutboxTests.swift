import Foundation
import Testing
import os

@testable import CloudSWE

@Suite("Outbox")
struct OutboxTests {
    private let folder = TemporaryFolder()

    private func yieldUntil(_ condition: () -> Bool) async {
        while !condition() {
            await Task.yield()
        }
    }

    // MARK: - Persistence before first attempt & cleanup on success

    @Test("Item is written to disk before the first attempt and removed on success")
    func savedBeforeFirstAttemptAndRemovedOnSuccess() async throws {
        let entered = SampleGate()
        let outbox = folder.outbox(OutboxTestService(holdingMessagesAt: entered))
        let request = SubmitMessageRequest.new("Check disk first")

        let sending = Task { try await outbox.send(request, to: .testChat) }
        await entered.arrived()
        // Before the first attempt finishes, the record is already on disk and visible in pending.
        #expect(folder.storage.loadAll().map(\.id) == [request.operationId])
        #expect(outbox.pending(for: ConversationRef.testChat.session).count == 1)
        #expect(outbox.pendingMessages(in: .testChat).first?.id == request.operationId)

        entered.release()
        #expect(try await sending.value.operationId == request.operationId)

        // Removed from disk and pending after success.
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(!folder.holds(request.operationId))
    }

    // MARK: - Retries, backoff, and byte-identical bodies

    @Test("No-answer and unconfirmed 503 retry with 1, 2, 4, 8, 15, 15 s backoff and byte-identical bodies")
    func retriesWithGrowingBackoffAndIdenticalBody() async throws {
        let failures: [ServiceError] = [
            .noAnswer, .refusal(.sandboxCreationUnconfirmed), .noAnswer, .badAnswer(status: 504), .noAnswer, .noAnswer,
        ]
        let sleeper = TestSleeper()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt <= failures.count { throw failures[attempt - 1] }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service, sleeper: sleeper)
        let request = SubmitMessageRequest.new("Retry me")

        #expect(try await outbox.send(request, to: .testChat).operationId == request.operationId)

        #expect(outbox.pending.isEmpty)
        #expect(await sleeper.delays == [1, 2, 4, 8, 15, 15].map { .seconds($0) })
        #expect(await service.calls == Array(repeating: .submitMessage(request, to: .testChat), count: 7))
    }

    @Test("Create session repeats exact body including omitted defaults on sandbox_creation_unconfirmed and noAnswer")
    func createSessionRetriesExactBody() async throws {
        let service = OutboxTestService(onCreate: { request, attempt in
            if attempt == 1 { throw ServiceError.refusal(.sandboxCreationUnconfirmed) }
            if attempt == 2 { throw ServiceError.noAnswer }
            return OutboxTestService.created(by: request)
        })
        let outbox = folder.outbox(service)
        // Leave template and model nil so we verify defaults are never filled in on retry.
        let request = CreateSessionRequest(operationId: .random(), environment: "dev")

        var told: [OperationID] = []
        try await outbox.startChat(request, firstMessage: .new()) { told.append($0.operationId) }

        #expect(told == [request.operationId])
        #expect(outbox.pending.isEmpty)
        let calls = await service.calls
        #expect(calls.count == 4)
        #expect(calls.dropLast() == [.createSession(request), .createSession(request), .createSession(request)])
    }

    @Test("Cancel retries on cancel_unconfirmed and rewind retries on noAnswer")
    func cancelAndRewindRetryWithSameID() async throws {
        let service = OutboxTestService(
            onCancel: { request, conversation, attempt in
                if attempt == 1 { throw ServiceError.refusal(.cancelUnconfirmed) }
                return OutboxTestService.answer(to: request, in: conversation)
            },
            onRewind: { request, _, attempt in
                if attempt == 1 { throw ServiceError.noAnswer }
                return OutboxTestService.receipt(for: request)
            })
        let outbox = folder.outbox(service)

        let cancel = CancelRunRequest(operationId: .random(), runId: .random())
        #expect(try await outbox.cancelRun(cancel, in: .testChat).operationId == cancel.operationId)

        let rewind = RewindRequest(operationId: .random(), before: EntryID("12"))
        let edited = SubmitMessageRequest.new("Edited")
        var rewound: [OperationID] = []
        let receipt = try await outbox.rewind(rewind, in: .testChat, thenSend: edited) {
            rewound.append($0.operationId)
        }
        #expect(rewound == [rewind.operationId])
        #expect(receipt.operationId == edited.operationId)

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [
            .cancelRun(cancel, in: .testChat), .cancelRun(cancel, in: .testChat),
            .rewind(rewind, in: .testChat), .rewind(rewind, in: .testChat),
            .submitMessage(edited, to: .rewoundTestChat),
        ])
    }

    // MARK: - Final refusals

    @Test("Final API refusal removes item from pending and disk and throws without retrying", arguments: [
        ServiceError.api(code: .known(.operationConflict), message: "Conflict", status: 409),
        .api(code: .known(.sessionBusy), message: "Busy", status: 409),
        .api(code: .known(.modelUnavailable), message: "No key", status: 503),
        .api(code: .known(.internalError), message: "Internal", status: 500),
        .api(code: .known(.sandboxUnreachable), message: "Unreachable", status: 503),
        .badAnswer(status: 400),
    ])
    func finalRefusalRemovesAndThrows(error: ServiceError) async throws {
        let sleeper = TestSleeper()
        let service = OutboxTestService(onSubmit: { _, _, _ in throw error })
        let outbox = folder.outbox(service, sleeper: sleeper)
        let request = SubmitMessageRequest.new("Refuse me")

        await #expect(throws: error) { try await outbox.send(request, to: .testChat) }

        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(!folder.holds(request.operationId))
        #expect(await service.calls.count == 1)
        #expect(await sleeper.delays.isEmpty)
    }

    @Test("A refusal is heard only once its item is off the disk, so a relaunch right then sends nothing")
    func aRefusalIsHeardAfterItsItemLeavesTheDisk() async throws {
        let network = SampleGate()
        let disk = SampleGate()
        let diskIsSlow = OSAllocatedUnfairLock(initialState: false)
        let busy = ServiceError.refusal(.sessionBusy)
        let service = OutboxTestService(onSubmit: { _, _, _ in
            try await network.pass()
            throw busy
        })
        let outbox = Outbox(
            service: service, directory: folder.url, sleep: { _ in },
            beforeWrite: { if diskIsSlow.withLock({ $0 }) { try? await disk.pass() } })
        let request = SubmitMessageRequest.new("Refuse me")
        let heard = OSAllocatedUnfairLock(initialState: false)
        let sending = Task {
            defer { heard.withLock { $0 = true } }
            return try await outbox.send(request, to: .testChat)
        }
        await network.arrived()
        // The server refuses while the disk is slow, so the item's removal waits.
        diskIsSlow.withLock { $0 = true }
        network.release()
        await disk.arrived()
        for _ in 0..<50 { await Task.yield() }
        // The app could die here with the item still on disk, to be sent again by the next launch: the server keeps
        // nothing of a busy refusal, so that send could run. Nobody may have been told it was refused.
        #expect(folder.storage.loadAll().map(\.id) == [request.operationId])
        #expect(!heard.withLock { $0 })

        disk.release()
        await #expect(throws: busy) { try await sending.value }
        // Told, and at that moment a relaunch finds nothing to send.
        #expect(folder.outbox(OutboxTestService()).pending.isEmpty)
        await outbox.waitUntilIdle()
    }

    @Test("A 2xx answer that doesn't read is sent again under the same ID, and the message never comes back")
    func unreadableSuccessIsSentAgainNotGivenBack() async throws {
        let sleeper = TestSleeper()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            // The server admitted it the first time; only its receipt didn't decode.
            if attempt == 1 { throw ServiceError.badAnswer(status: 202) }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service, sleeper: sleeper)
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }
        let request = SubmitMessageRequest.new("Admitted once")

        let receipt = try await outbox.send(request, to: .testChat)
        await outbox.waitUntilIdle()

        #expect(receipt.operationId == request.operationId)
        #expect(returned.isEmpty)
        #expect(await sleeper.delays == [.seconds(1)])
        #expect(await service.calls == [.submitMessage(request, to: .testChat), .submitMessage(request, to: .testChat)])
    }

    // MARK: - Waking the backoff

    @Test("retryNow sends an item waiting out its backoff at once, with the same ID and body, and only once")
    func retryNowWakesTheBackoff() async throws {
        // The backoff never ends by itself: only retryNow can end it.
        let backoff = SampleGate()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 { throw ServiceError.noAnswer }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service, sleeper: TestSleeper(gate: backoff))
        let request = SubmitMessageRequest.new("Sent offline")

        let sending = Task { try await outbox.send(request, to: .testChat) }
        await backoff.arrived()
        #expect(outbox.pending.first?.isRetrying == true)
        #expect(outbox.pending.first?.failures == 1)
        #expect(await service.calls.count == 1)

        outbox.retryNow()
        let receipt = try await sending.value
        await outbox.waitUntilIdle()

        #expect(receipt.operationId == request.operationId)
        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [.submitMessage(request, to: .testChat), .submitMessage(request, to: .testChat)])
    }

    @Test("retryNow leaves a request in flight alone, so it is never sent twice")
    func retryNowLeavesARequestInFlight() async throws {
        let inFlight = SampleGate()
        let service = OutboxTestService(holdingMessagesAt: inFlight)
        let outbox = folder.outbox(service)

        let sending = Task { try await outbox.send(.new("On its way"), to: .testChat) }
        await inFlight.arrived()
        outbox.retryNow()
        inFlight.release()
        _ = try await sending.value
        await outbox.waitUntilIdle()

        #expect(await service.calls.count == 1)
    }

    // MARK: - Killed mid-send / restart recovery (Inputs.ClientForgetsMessage & ClientForgetsCancel)

    @Test("Restart resumes a message killed mid-send with the same ID and exact bytes")
    func restartResumesMessageKilledMidSend() async throws {
        let request = SubmitMessageRequest.new("Never forget this message")
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onSubmit: { _, _, _ in try await answer() })
        } sending: {
            try await $0.send(request, to: .testChat)
        }

        let service = OutboxTestService()
        let outbox = folder.outbox(service)
        // Loaded into pending on init, with no network calls yet until resume().
        #expect(outbox.pending(for: ConversationRef.testChat.session).map(\.id) == [request.operationId])
        #expect(await service.calls.isEmpty)

        outbox.resume()
        await outbox.waitUntilIdle()

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [.submitMessage(request, to: .testChat)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("Restart resumes a cancel killed mid-send with the same ID and exact bytes")
    func restartResumesCancelKilledMidSend() async throws {
        let request = CancelRunRequest(operationId: .random(), runId: .random())
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onCancel: { _, _, _ in try await answer() })
        } sending: {
            try await $0.cancelRun(request, in: .testChat)
        }

        let restored = RestoredMessage(operationId: .random(), mode: .known(.steer), text: "Draft", attachments: [])
        let service = OutboxTestService(onCancel: { request, conversation, _ in
            OutboxTestService.answer(to: request, in: conversation, restoring: [restored])
        })
        let outbox = folder.outbox(service)
        #expect(outbox.pending(for: ConversationRef.testChat.session).count == 1)
        outbox.resume()
        await outbox.waitUntilIdle()

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [.cancelRun(request, in: .testChat)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("Cancelling the caller task does not drop or cancel the outbox item")
    func callerCancellationKeepsSending() async throws {
        let entered = SampleGate()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 {
                try await entered.pass()
                throw ServiceError.noAnswer
            }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service)

        let caller = Task { try await outbox.send(.new("Keep going"), to: .testChat) }
        await entered.arrived()
        caller.cancel()
        await #expect(throws: CancellationError.self) { try await caller.value }

        // Release the first attempt; the outbox retries and finishes even though the caller left.
        entered.release()
        await outbox.waitUntilIdle()

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls.count == 2)
        #expect(folder.storage.loadAll().isEmpty)
    }

    // MARK: - Image uploads

    @Test("Uploads finish before the message, repeat unchanged on noAnswer, and clean up disk")
    func uploadsRunBeforeMessageAndRepeatUnchanged() async throws {
        let png = OutboxImage(
            id: .random(), model: .init(data: Data([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02]), mediaType: .png),
            original: .init(data: Data([0x89, 0x50, 0x4E, 0x47, 0x03, 0x04, 0x05]), mediaType: .png))
        let jpeg = OutboxImage(id: .random(), model: .init(data: Data([0xFF, 0xD8, 0xFF, 0xE0]), mediaType: .jpeg))
        let sleeper = TestSleeper()
        let service = OutboxTestService(onUpload: { upload, attempt in
            // Fail the first attempt of the PNG's model copy and the first attempt of its original.
            if attempt == 1 || attempt == 3 { throw ServiceError.noAnswer }
            return OutboxTestService.stored(upload)
        })
        let outbox = folder.outbox(service, sleeper: sleeper)
        let request = SubmitMessageRequest.new("See attached", attachments: [png.id, jpeg.id])

        let receipt = try await outbox.send(request, images: [png, jpeg], to: .testChat)

        #expect(receipt.operationId == request.operationId)
        let pngCopy = OutboxTestService.Call.upload(png.id, png.model)
        let pngOriginal = OutboxTestService.Call.upload(png.id, try #require(png.original), original: true)
        #expect(await service.calls == [
            pngCopy, pngCopy, pngOriginal, pngOriginal, .upload(jpeg.id, jpeg.model),
            .submitMessage(request, to: .testChat),
        ])
        // Progress resets backoff between distinct failing uploads.
        #expect(await sleeper.delays == [.seconds(1), .seconds(1)])
        // Image files are deleted from disk when the item completes.
        await outbox.waitUntilIdle()
        #expect(!folder.holds(request.operationId))
    }

    @Test("Uploads survive restart and re-upload once if evicted before submitMessage")
    func uploadsSurviveRestartAndRecoverFromEviction() async throws {
        let image = OutboxImage(
            id: .random(), model: .init(data: Data([0x52, 0x49, 0x46, 0x46, 0x00, 0x01]), mediaType: .webp))
        let request = SubmitMessageRequest.new("After restart", attachments: [image.id])

        // First launch: the upload succeeds and the message hits signedOut, so the item stays on disk, its upload done.
        await folder.launchSignedOut(sending: request, images: [image])

        // Second launch: the message's first try sees attachment_not_found (evicted on the server), so the outbox
        // uploads the saved bytes again, unchanged, and finishes the message.
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 { throw ServiceError.refusal(.attachmentNotFound) }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = await folder.relaunch(service)

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [
            .submitMessage(request, to: .testChat), .upload(image.id, image.model),
            .submitMessage(request, to: .testChat),
        ])
    }

    @Test("An image still missing after its second upload refuses the message for good")
    func aSecondMissingImageIsFinal() async throws {
        let missing = ServiceError.refusal(.attachmentNotFound)
        // A third try would go through, so a message sent again after the second refusal fails here instead of looping.
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt < 3 { throw missing }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service)
        let image = OutboxImage.dot

        await #expect(throws: missing) {
            try await outbox.send(.new("Look", attachments: [image.id]), images: [image], to: .testChat)
        }

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls.count == 4, "an upload and a message, twice")
    }

    @Test("An item that can't be saved tells its caller, and the chat's later items still go")
    func anItemThatCannotBeSavedIsRefusedAlone() async throws {
        let service = OutboxTestService()
        let outbox = folder.outbox(service)
        let lost = SubmitMessageRequest.new("Lost", mode: .followUp)
        let next = SubmitMessageRequest.new("Next", mode: .followUp)
        // A file where the item's folder goes fails its save, as a full disk does.
        try FileManager.default.createDirectory(at: folder.url, withIntermediateDirectories: true)
        try Data().write(to: folder.url.appending(path: lost.operationId.rawValue))

        let refused = Task { try await outbox.send(lost, to: .testChat) }
        let sent = Task { try await outbox.send(next, to: .testChat) }
        await #expect(throws: (any Error).self) { try await refused.value }
        #expect(try await sent.value.operationId == next.operationId)

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [.submitMessage(next, to: .testChat)])
    }

    @Test("Final refusal on attachment upload removes item and image files without sending message")
    func uploadFinalRefusalCleansUp() async throws {
        let error = ServiceError.refusal(.attachmentTooLarge)
        let service = OutboxTestService(onUpload: { _, _ in throw error })
        let outbox = folder.outbox(service)
        let image = OutboxImage.dot
        let request = SubmitMessageRequest.new("Big", attachments: [image.id])

        await #expect(throws: error) { try await outbox.send(request, images: [image], to: .testChat) }

        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(!folder.holds(request.operationId))
        #expect(await service.calls.count == 1)
    }

    // MARK: - Per-session ordering & cross-session independence

    @Test("Items in one session drain strictly in creation order, while another session runs independently")
    func orderPerSessionIsKept() async throws {
        let chat = ConversationRef.testChat
        let first = SubmitMessageRequest.new("1", mode: .steer)
        let second = SubmitMessageRequest.new("2", mode: .steer)
        let cancel = CancelRunRequest(operationId: .random(), runId: .random())
        let other = SubmitMessageRequest.new("B", mode: .steer)
        let gate = SampleGate()
        let service = OutboxTestService(onSubmit: { request, conversation, _ in
            if request == first { try await gate.pass() }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service)
        var waiting: [OperationID] { outbox.pending(for: chat.session).map(\.id) }

        let task1 = Task { try await outbox.send(first, to: chat) }
        await gate.arrived()
        let task2 = Task { try await outbox.send(second, to: chat) }
        await yieldUntil { waiting == [first.operationId, second.operationId] }
        let task3 = Task { try await outbox.cancelRun(cancel, in: chat) }
        await yieldUntil { waiting == [first.operationId, second.operationId, cancel.operationId] }

        // The other chat completes immediately even while this one is blocked on its first message.
        #expect(try await outbox.send(other, to: .otherTestChat).operationId == other.operationId)
        // While that is blocked, neither of the two behind it has been attempted.
        #expect(await service.calls.count == 2)

        gate.release()
        _ = try await task1.value
        _ = try await task2.value
        _ = try await task3.value

        #expect(await service.calls.filter { $0 != .submitMessage(other, to: .otherTestChat) } == [
            .submitMessage(first, to: chat), .submitMessage(second, to: chat), .cancelRun(cancel, in: chat),
        ])
    }

    @Test("Restart drains persisted items for one session in exact creation order")
    func restartPreservesPerSessionOrder() async throws {
        let messages = (0..<4).map { SubmitMessageRequest.new("Msg \($0)") }
        var paused: Outbox? = folder.outbox(OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }))
        for message in messages {
            await #expect(throws: ServiceError.signedOut) { try await paused?.send(message, to: .testChat) }
        }
        paused = nil

        let service = OutboxTestService()
        await folder.relaunch(service)
        #expect(await service.calls == messages.map { .submitMessage($0, to: .testChat) })
    }

    // MARK: - Signed-out pause & resume

    @Test("Signed out pauses all lanes, keeps all items on disk, and resume finishes them")
    func signedOutPausesAndKeepsItems() async throws {
        let first = SubmitMessageRequest.new("First")
        let second = SubmitMessageRequest.new("Second")
        let gate = SampleGate()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 {
                try await gate.pass()
                throw ServiceError.signedOut
            }
            return OutboxTestService.receipt(for: request, in: conversation)
        })
        let outbox = folder.outbox(service)

        let task1 = Task { try await outbox.send(first, to: .testChat) }
        await gate.arrived()
        let task2 = Task { try await outbox.send(second, to: .testChat) }
        await yieldUntil { outbox.pending.map(\.id) == [first.operationId, second.operationId] }

        gate.release()
        await #expect(throws: ServiceError.signedOut) { try await task1.value }
        await #expect(throws: ServiceError.signedOut) { try await task2.value }

        #expect(outbox.isPaused)
        #expect(outbox.pending.map(\.id) == [first.operationId, second.operationId])
        #expect(outbox.pending.allSatisfy { !$0.isRetrying })
        #expect(folder.storage.loadAll().map(\.id) == [first.operationId, second.operationId])
        // The second was never attempted while paused.
        #expect(await service.calls.count == 1)

        // Sign back in and resume.
        outbox.resume()
        #expect(!outbox.isPaused)
        await outbox.waitUntilIdle()

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [
            .submitMessage(first, to: .testChat), .submitMessage(first, to: .testChat),
            .submitMessage(second, to: .testChat),
        ])
    }

    @Test("An explicit sign-out drops everything unsent, tells every waiter, and sends nothing more")
    func discardAllStopsTheOutbox() async throws {
        let backoff = SampleGate()
        // Offline: every send gets no answer, so the worker sleeps in backoff between attempts.
        let service = OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.noAnswer })
        let outbox = folder.outbox(service, sleeper: TestSleeper(gate: backoff))

        let sendingFirst = Task { try await outbox.send(.new("First"), to: .testChat) }
        let sendingSecond = Task { try await outbox.send(.new("Second"), to: .otherTestChat) }
        await backoff.arrived()
        await yieldUntil { outbox.pending.count == 2 }

        outbox.discardAll()

        await #expect(throws: ServiceError.signedOut) { try await sendingFirst.value }
        await #expect(throws: ServiceError.signedOut) { try await sendingSecond.value }
        #expect(outbox.isPaused)
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(folder.storage.loadAll().isEmpty)

        // A worker woken from its backoff finds nothing to send.
        let sent = await service.calls.count
        backoff.release()
        await outbox.waitUntilIdle()
        for _ in 0..<50 { await Task.yield() }
        #expect(await service.calls.count == sent)

        // A later send under the old outbox is refused, not queued for the next account.
        await #expect(throws: ServiceError.signedOut) { try await outbox.send(.new("Late"), to: .testChat) }
        #expect(outbox.pending.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
        outbox.resume()
        #expect(outbox.isPaused)
    }

    // MARK: - Duplicate enqueue

    @Test("Re-enqueuing the same operation ID with a different body fails with operation_conflict without altering the queued item")
    func duplicateOperationIDConflictDoesNotOverwrite() async throws {
        let gate = SampleGate()
        let service = OutboxTestService(holdingMessagesAt: gate)
        let outbox = folder.outbox(service)
        let original = SubmitMessageRequest.new("Original")
        var conflicting = original
        conflicting.text = "Different"

        let first = Task { try await outbox.send(original, to: .testChat) }
        await gate.arrived()
        let error = await serviceError { try await outbox.send(conflicting, to: .testChat) }
        #expect(error?.code == .operationConflict)

        gate.release()
        _ = try await first.value
        #expect(await service.calls == [.submitMessage(original, to: .testChat)])
    }

    @Test("Re-enqueuing the same operation ID with the same body joins the pending item without sending twice")
    func duplicateOperationIDSameBodyJoinsPendingItem() async throws {
        let gate = SampleGate()
        let service = OutboxTestService(holdingMessagesAt: gate)
        let outbox = folder.outbox(service)
        let request = SubmitMessageRequest.new("Same")

        let first = Task { try await outbox.send(request, to: .testChat) }
        await gate.arrived()
        let second = Task { try await outbox.send(request, to: .testChat) }
        await Task.yield()
        #expect(outbox.pending.count == 1)

        gate.release()
        let receipt = try await first.value
        #expect(try await second.value == receipt)
        #expect(await service.calls.count == 1)
    }
}
