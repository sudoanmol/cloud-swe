import Foundation
import Testing
import os

@testable import CloudSWE

@Suite("Outbox")
struct OutboxTests {
    private let sessionA = SessionID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    private let sessionB = SessionID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")

    private var conversationA: ConversationRef {
        ConversationRef(session: sessionA, conversation: ConversationID("1"))
    }

    private var conversationB: ConversationRef {
        ConversationRef(session: sessionB, conversation: ConversationID("1"))
    }

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(component: "cloudswe-outbox-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func removeTempDir(_ dir: URL) {
        try? FileManager.default.removeItem(at: dir)
    }

    private func yieldUntil(_ condition: () -> Bool) async {
        while !condition() {
            await Task.yield()
        }
    }

    // MARK: - Persistence before first attempt & cleanup on success

    @Test("Item is written to disk before the first attempt and removed on success")
    func savedBeforeFirstAttemptAndRemovedOnSuccess() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let storage = OutboxStorage(directory: dir)
        let recordURL = storage.recordURL(for: opID)
        let sleeper = TestSleeper()
        let entered = AsyncGate()

        let service = OutboxTestService(
            onSubmit: { request, conversation, _ in
                try await entered.wait()
                return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
            }
        )
        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Check disk first")

        let sendTask = Task {
            try await outbox.send(request, to: conversationA)
        }

        await entered.waitUntilEntered()
        // Before the first attempt finishes, the record is already on disk and visible in pending.
        #expect(FileManager.default.fileExists(atPath: recordURL.path(percentEncoded: false)))
        #expect(outbox.pending(for: sessionA).count == 1)
        #expect(outbox.pendingMessages(in: conversationA).first?.id == opID)

        await entered.release()
        let receipt = try await sendTask.value
        #expect(receipt.operationId == opID)

        // Removed from disk and pending after success.
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(!FileManager.default.fileExists(atPath: storage.itemDirectory(for: opID).path(percentEncoded: false)))
        #expect(outbox.recentEvents.last == OutboxEvent(id: opID, sessionID: sessionA, outcome: .succeeded(.submittedMessage(receipt))))
    }

    // MARK: - Retries, backoff, and byte-identical bodies

    @Test("No-answer and unconfirmed 503 retry with 1, 2, 4, 8, 15, 15 s backoff and byte-identical bodies")
    func retriesWithGrowingBackoffAndIdenticalBody() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let sleeper = TestSleeper()
        let service = OutboxTestService(
            onSubmit: { request, conversation, attempt in
                switch attempt {
                case 1: throw ServiceError.noAnswer
                case 2: throw ServiceError.api(code: .known(.messageUnconfirmed), message: "Unconfirmed", status: 503)
                case 3: throw ServiceError.noAnswer
                case 4: throw ServiceError.badAnswer(status: 504)
                case 5: throw ServiceError.noAnswer
                case 6: throw ServiceError.noAnswer
                default: return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
                }
            }
        )

        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        let request = SubmitMessageRequest(operationId: opID, mode: .reject, text: "Retry me")
        let expectedBody = try JSONEncoder.cloudSWE.encode(request)

        let receipt = try await outbox.send(request, to: conversationA)
        #expect(receipt.operationId == opID)
        #expect(outbox.pending.isEmpty)

        let delays = await sleeper.delays
        #expect(delays == [.seconds(1), .seconds(2), .seconds(4), .seconds(8), .seconds(15), .seconds(15)])

        let calls = await service.calls
        #expect(calls.count == 7)
        for call in calls {
            guard case .submitMessage(let id, let conv, let body) = call else {
                Issue.record("Unexpected call: \(call)")
                return
            }
            #expect(id == opID)
            #expect(conv == conversationA)
            #expect(body == expectedBody)
        }
    }

    @Test("Create session repeats exact body including omitted defaults on sandbox_creation_unconfirmed and noAnswer")
    func createSessionRetriesExactBody() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let sleeper = TestSleeper()
        let service = OutboxTestService(
            onCreate: { request, attempt in
                if attempt == 1 {
                    throw ServiceError.api(code: .known(.sandboxCreationUnconfirmed), message: "Unconfirmed", status: 503)
                }
                if attempt == 2 {
                    throw ServiceError.noAnswer
                }
                return OutboxTestService.sampleCreateResponse(for: request.operationId)
            }
        )

        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        // Leave template and model nil so we verify defaults are never filled in on retry.
        let request = CreateSessionRequest(operationId: opID, environment: "dev")
        let expectedBody = try JSONEncoder.cloudSWE.encode(request)

        let response = try await outbox.createSession(request)
        #expect(response.operationId == opID)
        #expect(outbox.pending.isEmpty)

        let calls = await service.calls
        #expect(calls.count == 3)
        for call in calls {
            guard case .createSession(let id, let body) = call else {
                Issue.record("Unexpected call: \(call)")
                return
            }
            #expect(id == opID)
            #expect(body == expectedBody)
        }
    }

    @Test("Cancel retries on cancel_unconfirmed and rewind retries on noAnswer")
    func cancelAndRewindRetryWithSameID() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let sleeper = TestSleeper()
        let cancelOp = OperationID.random()
        let rewindOp = OperationID.random()
        let runID = RunID.random()

        let service = OutboxTestService(
            onCancel: { request, conversation, attempt in
                if attempt == 1 {
                    throw ServiceError.api(code: .known(.cancelUnconfirmed), message: "Unconfirmed", status: 503)
                }
                return OutboxTestService.sampleCancelResponse(for: request, in: conversation)
            },
            onRewind: { request, conversation, attempt in
                if attempt == 1 { throw ServiceError.noAnswer }
                return OutboxTestService.sampleRewindReceipt(for: request.operationId, in: conversation)
            }
        )

        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })

        let cancelRequest = CancelRunRequest(operationId: cancelOp, runId: runID)
        let cancelResponse = try await outbox.cancelRun(cancelRequest, in: conversationA)
        #expect(cancelResponse.operationId == cancelOp)

        let rewindRequest = RewindRequest(operationId: rewindOp, before: EntryID("12"))
        let edited = SubmitMessageRequest(operationId: .random(), mode: .reject, text: "Edited")
        var rewound: [OperationID] = []
        let editReceipt = try await outbox.rewind(rewindRequest, in: conversationA, thenSend: edited) {
            rewound.append($0.operationId)
        }
        #expect(rewound == [rewindOp])
        #expect(editReceipt.operationId == edited.operationId)

        #expect(outbox.pending.isEmpty)
        let calls = await service.calls
        #expect(calls.count == 5)
        let cancelBody = try JSONEncoder.cloudSWE.encode(cancelRequest)
        let rewindBody = try JSONEncoder.cloudSWE.encode(rewindRequest)
        #expect(calls[0] == .cancelRun(operationId: cancelOp, conversation: conversationA, body: cancelBody))
        #expect(calls[1] == .cancelRun(operationId: cancelOp, conversation: conversationA, body: cancelBody))
        #expect(calls[2] == .rewind(operationId: rewindOp, conversation: conversationA, body: rewindBody))
        #expect(calls[3] == .rewind(operationId: rewindOp, conversation: conversationA, body: rewindBody))
        let newConversation = ConversationRef(session: sessionA, conversation: ConversationID("2"))
        #expect(calls[4] == .submitMessage(
            operationId: edited.operationId, conversation: newConversation, body: try JSONEncoder.cloudSWE.encode(edited)))
    }

    // MARK: - Final refusals

    @Test("Final API refusal removes item from pending and disk and throws without retrying", arguments: [
        ServiceError.api(code: .known(.operationConflict), message: "Conflict", status: 409),
        ServiceError.api(code: .known(.sessionBusy), message: "Busy", status: 409),
        ServiceError.api(code: .known(.modelUnavailable), message: "No key", status: 503),
        ServiceError.api(code: .known(.internalError), message: "Internal", status: 500),
        ServiceError.api(code: .known(.sandboxUnreachable), message: "Unreachable", status: 503),
        ServiceError.badAnswer(status: 400),
    ])
    func finalRefusalRemovesAndThrows(error: ServiceError) async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let storage = OutboxStorage(directory: dir)
        let sleeper = TestSleeper()
        let service = OutboxTestService(onSubmit: { _, _, _ in throw error })

        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        let request = SubmitMessageRequest(operationId: opID, mode: .reject, text: "Refuse me")

        await #expect(throws: error) {
            try await outbox.send(request, to: conversationA)
        }

        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(!FileManager.default.fileExists(atPath: storage.itemDirectory(for: opID).path(percentEncoded: false)))
        #expect(await service.calls.count == 1)
        #expect(await sleeper.delays.isEmpty)
        #expect(outbox.recentEvents.last == OutboxEvent(id: opID, sessionID: sessionA, outcome: .failed(error)))
    }

    @Test("A refusal is heard only once its item is off the disk, so a relaunch right then sends nothing")
    func aRefusalIsHeardAfterItsItemLeavesTheDisk() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let network = SampleGate()
        let disk = SampleGate()
        let diskIsSlow = OSAllocatedUnfairLock(initialState: false)
        let busy = ServiceError.api(code: .known(.sessionBusy), message: "Busy", status: 409)
        let service = OutboxTestService(onSubmit: { _, _, _ in
            try await network.pass()
            throw busy
        })
        let outbox = Outbox(
            service: service, directory: dir, sleep: { _ in },
            beforeWrite: { if diskIsSlow.withLock({ $0 }) { try? await disk.pass() } })
        let request = SubmitMessageRequest(operationId: .random(), mode: .reject, text: "Refuse me")
        let heard = OSAllocatedUnfairLock(initialState: false)
        let sending = Task {
            defer { heard.withLock { $0 = true } }
            return try await outbox.send(request, to: conversationA)
        }
        await network.arrived()
        // The server refuses while the disk is slow, so the item's removal waits.
        diskIsSlow.withLock { $0 = true }
        network.release()
        await disk.arrived()
        for _ in 0..<50 { await Task.yield() }
        // The app could die here with the item still on disk, to be sent again by the next launch: the server keeps
        // nothing of a busy refusal, so that send could run. Nobody may have been told it was refused.
        #expect(OutboxStorage(directory: dir).loadAll().map(\.operationId) == [request.operationId])
        #expect(!heard.withLock { $0 })

        disk.release()
        await #expect(throws: busy) { try await sending.value }
        // Told, and at that moment a relaunch finds nothing to send.
        let relaunched = Outbox(service: OutboxTestService(), directory: dir, sleep: { _ in })
        #expect(relaunched.pending.isEmpty)
        await outbox.waitUntilIdle()
    }

    @Test("A 2xx answer that doesn't read is sent again under the same ID, and the message never comes back")
    func unreadableSuccessIsSentAgainNotGivenBack() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let sleeper = TestSleeper()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            // The server admitted it the first time; only its receipt didn't decode.
            if attempt == 1 { throw ServiceError.badAnswer(status: 202) }
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })
        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }
        let request = SubmitMessageRequest(operationId: opID, mode: .reject, text: "Admitted once")

        let receipt = try await outbox.send(request, to: conversationA)
        await outbox.waitUntilIdle()

        #expect(receipt.operationId == opID)
        #expect(returned.isEmpty)
        #expect(await sleeper.delays == [.seconds(1)])
        let body = try JSONEncoder.cloudSWE.encode(request)
        #expect(await service.calls == [
            .submitMessage(operationId: opID, conversation: conversationA, body: body),
            .submitMessage(operationId: opID, conversation: conversationA, body: body),
        ])
    }

    // MARK: - Waking the backoff

    @Test("retryNow sends an item waiting out its backoff at once, with the same ID and body, and only once")
    func retryNowWakesTheBackoff() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let backoff = AsyncGate()
        let sleeper = TestSleeper()
        // The backoff never ends by itself: only retryNow can end it.
        await sleeper.setHook { _, _ in try await backoff.wait() }
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 { throw ServiceError.noAnswer }
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })
        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        let request = SubmitMessageRequest(operationId: opID, mode: .reject, text: "Sent offline")

        let sending = Task { try await outbox.send(request, to: conversationA) }
        await backoff.waitUntilEntered()
        #expect(outbox.pending.first?.status == .retrying(attempt: 1))
        #expect(await service.calls.count == 1)

        outbox.retryNow()
        let receipt = try await sending.value
        await outbox.waitUntilIdle()

        #expect(receipt.operationId == opID)
        #expect(outbox.pending.isEmpty)
        let body = try JSONEncoder.cloudSWE.encode(request)
        #expect(await service.calls == [
            .submitMessage(operationId: opID, conversation: conversationA, body: body),
            .submitMessage(operationId: opID, conversation: conversationA, body: body),
        ])
    }

    @Test("retryNow leaves a request in flight alone, so it is never sent twice")
    func retryNowLeavesARequestInFlight() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let inFlight = AsyncGate()
        let service = OutboxTestService(onSubmit: { request, conversation, _ in
            try await inFlight.wait()
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let request = SubmitMessageRequest(operationId: opID, mode: .reject, text: "On its way")

        let sending = Task { try await outbox.send(request, to: conversationA) }
        await inFlight.waitUntilEntered()
        outbox.retryNow()
        await inFlight.release()
        _ = try await sending.value
        await outbox.waitUntilIdle()

        #expect(await service.calls.count == 1)
    }

    // MARK: - Killed mid-send / restart recovery (Inputs.ClientForgetsMessage & ClientForgetsCancel)

    @Test("Restart resumes a message killed mid-send with the same ID and exact bytes")
    func restartResumesMessageKilledMidSend() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Never forget this message")
        let expectedBody = try JSONEncoder.cloudSWE.encode(request)
        let entered = AsyncGate()

        // First launch: killed while the first send attempt is in flight.
        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in }
        )

        let sendTask = Task { [outbox1] in
            try await outbox1?.send(request, to: conversationA)
        }
        await entered.waitUntilEntered()

        // Simulate app termination before any answer arrives.
        weak let weakOutbox = outbox1
        sendTask.cancel()
        _ = await sendTask.result
        outbox1 = nil
        #expect(weakOutbox == nil)

        // Second launch on the same directory.
        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })

        // Loaded into pending on init, with no network calls yet until resume().
        #expect(outbox2.pending(for: sessionA).count == 1)
        #expect(outbox2.pending(for: sessionA).first?.id == opID)
        #expect(await service2.calls.isEmpty)

        outbox2.resume()
        await outbox2.waitUntilIdle()

        #expect(outbox2.pending.isEmpty)
        let calls = await service2.calls
        #expect(calls == [.submitMessage(operationId: opID, conversation: conversationA, body: expectedBody)])
        let expectedReceipt = OutboxTestService.sampleReceipt(for: opID, in: conversationA)
        #expect(outbox2.recentEvents == [
            OutboxEvent(id: opID, sessionID: sessionA, outcome: .succeeded(.submittedMessage(expectedReceipt)))
        ])
    }

    @Test("Restart resumes a cancel killed mid-send with the same ID and exact bytes")
    func restartResumesCancelKilledMidSend() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let runID = RunID.random()
        let request = CancelRunRequest(operationId: opID, runId: runID)
        let expectedBody = try JSONEncoder.cloudSWE.encode(request)
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onCancel: { _, _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in }
        )

        let cancelTask = Task { [outbox1] in
            try await outbox1?.cancelRun(request, in: conversationA)
        }
        await entered.waitUntilEntered()

        weak let weakOutbox = outbox1
        cancelTask.cancel()
        _ = await cancelTask.result
        outbox1 = nil
        #expect(weakOutbox == nil)

        let restored = [
            RestoredMessage(operationId: OperationID.random(), mode: .known(.steer), text: "Draft", attachments: [])
        ]
        let service2 = OutboxTestService(onCancel: { req, conv, _ in
            OutboxTestService.sampleCancelResponse(for: req, in: conv, restoredMessages: restored)
        })
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })

        #expect(outbox2.pending(for: sessionA).count == 1)
        outbox2.resume()
        await outbox2.waitUntilIdle()

        #expect(outbox2.pending.isEmpty)
        let calls = await service2.calls
        #expect(calls == [.cancelRun(operationId: opID, conversation: conversationA, body: expectedBody)])
        let expectedResponse = OutboxTestService.sampleCancelResponse(
            for: request, in: conversationA, restoredMessages: restored
        )
        #expect(outbox2.recentEvents == [
            OutboxEvent(id: opID, sessionID: sessionA, outcome: .succeeded(.cancelledRun(expectedResponse)))
        ])
    }

    @Test("Restart preserves omitted defaults on createSession and replays rewind")
    func restartResumesCreateSessionAndRewind() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let createOp = OperationID.random()
        let rewindOp = OperationID.random()
        let createReq = CreateSessionRequest(operationId: createOp, repo: InitialRepo(url: "https://github.com/octo/app"))
        let rewindReq = RewindRequest(operationId: rewindOp, before: EntryID("7"))
        let edited = SubmitMessageRequest(operationId: .random(), mode: .reject, text: "Edited")

        // Persist directly through outbox1 while paused on signedOut, then drop outbox1.
        let service1 = OutboxTestService(
            onCreate: { _, _ in throw ServiceError.signedOut },
            onRewind: { _, _, _ in throw ServiceError.signedOut }
        )
        var outbox1: Outbox? = Outbox(service: service1, directory: dir, sleep: { _ in })
        await #expect(throws: ServiceError.signedOut) {
            try await outbox1?.createSession(createReq)
        }
        await #expect(throws: ServiceError.signedOut) {
            try await outbox1?.rewind(rewindReq, in: conversationA, thenSend: edited)
        }
        outbox1 = nil

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        #expect(outbox2.pending.count(where: { $0.sessionID == nil }) == 1)
        #expect(outbox2.pending(for: sessionA).count == 1)

        outbox2.resume()
        await outbox2.waitUntilIdle()

        #expect(outbox2.pending.isEmpty)
        let calls = Set(await service2.calls)
        #expect(calls == [
            .createSession(operationId: createOp, body: try JSONEncoder.cloudSWE.encode(createReq)),
            .rewind(operationId: rewindOp, conversation: conversationA, body: try JSONEncoder.cloudSWE.encode(rewindReq)),
            .submitMessage(
                operationId: edited.operationId,
                conversation: ConversationRef(session: sessionA, conversation: ConversationID("2")),
                body: try JSONEncoder.cloudSWE.encode(edited)),
        ])
    }

    @Test("Cancelling the caller task does not drop or cancel the outbox item")
    func callerCancellationKeepsSending() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let entered = AsyncGate()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 {
                try await entered.wait()
                throw ServiceError.noAnswer
            }
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Keep going")

        let caller = Task {
            try await outbox.send(request, to: conversationA)
        }
        await entered.waitUntilEntered()
        caller.cancel()

        await #expect(throws: CancellationError.self) {
            try await caller.value
        }

        // Release the first attempt; the outbox retries and finishes even though the caller left.
        await entered.release()
        await outbox.waitUntilIdle()

        #expect(outbox.pending.isEmpty)
        #expect(await service.calls.count == 2)
        #expect(outbox.recentEvents.count == 1)
    }

    // MARK: - Image uploads

    @Test("Uploads finish before the message, repeat unchanged on noAnswer, and clean up disk")
    func uploadsRunBeforeMessageAndRepeatUnchanged() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let img1ID = AttachmentID.random()
        let img2ID = AttachmentID.random()
        let img1Model = Data([0x89, 0x50, 0x4E, 0x47, 0x01, 0x02])
        let img1Orig = Data([0x89, 0x50, 0x4E, 0x47, 0x03, 0x04, 0x05])
        let img2Model = Data([0xFF, 0xD8, 0xFF, 0xE0])

        let images = [
            OutboxImage(
                id: img1ID,
                model: OutboxImageFile(data: img1Model, mediaType: .png),
                original: OutboxImageFile(data: img1Orig, mediaType: .png)
            ),
            OutboxImage(
                id: img2ID,
                model: OutboxImageFile(data: img2Model, mediaType: .jpeg)
            ),
        ]

        let sleeper = TestSleeper()
        let storage = OutboxStorage(directory: dir)
        let service = OutboxTestService(
            onUpload: { upload, attempt in
                // Fail the first attempt of img1's model copy and the first attempt of img1's original.
                if attempt == 1 || attempt == 3 {
                    throw ServiceError.noAnswer
                }
                return Attachment(id: upload.id, mediaType: .known(upload.mediaType), bytes: upload.data.count)
            }
        )

        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "See attached", attachments: [img1ID, img2ID])
        let receipt = try await outbox.send(request, images: images, to: conversationA)
        #expect(receipt.operationId == opID)

        let expected1Model = OutboxTestService.RecordedUpload(
            id: img1ID, session: sessionA, data: img1Model, mediaType: .png, original: false
        )
        let expected1Orig = OutboxTestService.RecordedUpload(
            id: img1ID, session: sessionA, data: img1Orig, mediaType: .png, original: true
        )
        let expected2Model = OutboxTestService.RecordedUpload(
            id: img2ID, session: sessionA, data: img2Model, mediaType: .jpeg, original: false
        )
        let expectedBody = try JSONEncoder.cloudSWE.encode(request)

        let calls = await service.calls
        #expect(calls == [
            .uploadAttachment(expected1Model), // attempt 1 -> noAnswer
            .uploadAttachment(expected1Model), // attempt 2 -> 201 (exact same bytes)
            .uploadAttachment(expected1Orig),  // attempt 3 -> noAnswer
            .uploadAttachment(expected1Orig),  // attempt 4 -> 201 (exact same bytes)
            .uploadAttachment(expected2Model), // attempt 5 -> 201
            .submitMessage(operationId: opID, conversation: conversationA, body: expectedBody),
        ])

        // Progress resets backoff between distinct failing uploads.
        #expect(await sleeper.delays == [.seconds(1), .seconds(1)])
        // Image files are deleted from disk when the item completes.
        await outbox.waitUntilIdle()
        #expect(!FileManager.default.fileExists(atPath: storage.itemDirectory(for: opID).path(percentEncoded: false)))
    }

    @Test("Uploads survive restart and re-upload once if evicted before submitMessage")
    func uploadsSurviveRestartAndRecoverFromEviction() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let imgID = AttachmentID.random()
        let bytes = Data([0x52, 0x49, 0x46, 0x46, 0x00, 0x01])
        let image = OutboxImage(id: imgID, model: OutboxImageFile(data: bytes, mediaType: .webp))
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "After restart", attachments: [imgID])

        // First launch: upload succeeds, submitMessage hits signedOut so item stays on disk with uploadedModel = true.
        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }),
            directory: dir,
            sleep: { _ in }
        )
        await #expect(throws: ServiceError.signedOut) {
            try await outbox1?.send(request, images: [image], to: conversationA)
        }
        outbox1 = nil

        // Second launch: first submitMessage sees attachment_not_found (evicted on server), so outbox re-uploads
        // the persisted bytes unchanged and finishes submitMessage.
        let service2 = OutboxTestService(onSubmit: { req, conv, attempt in
            if attempt == 1 {
                throw ServiceError.api(code: .known(.attachmentNotFound), message: "Missing", status: 404)
            }
            return OutboxTestService.sampleReceipt(for: req.operationId, in: conv)
        })
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        outbox2.resume()
        await outbox2.waitUntilIdle()

        #expect(outbox2.pending.isEmpty)
        let body = try JSONEncoder.cloudSWE.encode(request)
        let expectedUpload = OutboxTestService.RecordedUpload(
            id: imgID, session: sessionA, data: bytes, mediaType: .webp, original: false
        )
        #expect(await service2.calls == [
            .submitMessage(operationId: opID, conversation: conversationA, body: body),
            .uploadAttachment(expectedUpload),
            .submitMessage(operationId: opID, conversation: conversationA, body: body),
        ])
    }

    @Test("Final refusal on attachment upload removes item and image files without sending message")
    func uploadFinalRefusalCleansUp() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let imgID = AttachmentID.random()
        let storage = OutboxStorage(directory: dir)
        let error = ServiceError.api(code: .known(.attachmentTooLarge), message: "Too big", status: 413)
        let service = OutboxTestService(onUpload: { _, _ in throw error })

        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Big", attachments: [imgID])
        let image = OutboxImage(id: imgID, model: OutboxImageFile(data: Data([1, 2, 3]), mediaType: .png))

        await #expect(throws: error) {
            try await outbox.send(request, images: [image], to: conversationA)
        }

        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(!FileManager.default.fileExists(atPath: storage.itemDirectory(for: opID).path(percentEncoded: false)))
        #expect(await service.calls.count == 1)
    }

    // MARK: - Per-session ordering & cross-session independence

    @Test("Items in one session drain strictly in creation order, while another session runs independently")
    func orderPerSessionIsKept() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let op1 = OperationID.random()
        let op2 = OperationID.random()
        let op3 = OperationID.random()
        let opB = OperationID.random()

        let gate1 = AsyncGate()
        let service = OutboxTestService(
            onSubmit: { request, conversation, _ in
                if request.operationId == op1 {
                    try await gate1.wait()
                }
                return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
            }
        )

        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })

        let task1 = Task { try await outbox.send(SubmitMessageRequest(operationId: op1, mode: .steer, text: "1"), to: conversationA) }
        await gate1.waitUntilEntered()

        let task2 = Task { try await outbox.send(SubmitMessageRequest(operationId: op2, mode: .steer, text: "2"), to: conversationA) }
        await yieldUntil { outbox.pending(for: sessionA).map(\.id) == [op1, op2] }
        let task3 = Task { try await outbox.cancelRun(CancelRunRequest(operationId: op3, runId: RunID.random()), in: conversationA) }
        await yieldUntil { outbox.pending(for: sessionA).map(\.id) == [op1, op2, op3] }

        // Session B completes immediately even while Session A is blocked on op1.
        let receiptB = try await outbox.send(SubmitMessageRequest(operationId: opB, mode: .steer, text: "B"), to: conversationB)
        #expect(receiptB.operationId == opB)

        // While op1 is still blocked, neither op2 nor op3 has been attempted.
        let callsBeforeRelease = await service.calls
        #expect(callsBeforeRelease.count == 2)

        await gate1.release()
        _ = try await task1.value
        _ = try await task2.value
        _ = try await task3.value

        let calls = await service.calls
        let sessionACallIDs = calls.compactMap { call -> OperationID? in
            switch call {
            case .submitMessage(let id, let conv, _) where conv.session == sessionA: id
            case .cancelRun(let id, let conv, _) where conv.session == sessionA: id
            default: nil
            }
        }
        #expect(sessionACallIDs == [op1, op2, op3])
    }

    @Test("Restart drains persisted items for one session in exact creation order")
    func restartPreservesPerSessionOrder() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let ids = (0..<4).map { _ in OperationID.random() }
        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }),
            directory: dir,
            sleep: { _ in }
        )

        for (index, id) in ids.enumerated() {
            await #expect(throws: ServiceError.signedOut) {
                try await outbox1?.send(SubmitMessageRequest(operationId: id, mode: .steer, text: "Msg \(index)"), to: conversationA)
            }
        }
        outbox1 = nil

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        outbox2.resume()
        await outbox2.waitUntilIdle()

        let receivedIDs = await service2.calls.compactMap { call -> OperationID? in
            if case .submitMessage(let id, _, _) = call { id } else { nil }
        }
        #expect(receivedIDs == ids)
    }

    // MARK: - Signed-out pause & resume

    @Test("Signed out pauses all lanes, keeps all items on disk, and resume finishes them")
    func signedOutPausesAndKeepsItems() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let op1 = OperationID.random()
        let op2 = OperationID.random()
        let storage = OutboxStorage(directory: dir)
        let gate1 = AsyncGate()

        let service = OutboxTestService(onSubmit: { request, conversation, _ in
            if request.operationId == op1 {
                try await gate1.wait()
                throw ServiceError.signedOut
            }
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })

        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let req1 = SubmitMessageRequest(operationId: op1, mode: .steer, text: "First")
        let req2 = SubmitMessageRequest(operationId: op2, mode: .steer, text: "Second")

        let task1 = Task { try await outbox.send(req1, to: conversationA) }
        await gate1.waitUntilEntered()
        let task2 = Task { try await outbox.send(req2, to: conversationA) }
        await yieldUntil { outbox.pending(for: sessionA).map(\.id) == [op1, op2] }

        await gate1.release()
        await #expect(throws: ServiceError.signedOut) { try await task1.value }
        await #expect(throws: ServiceError.signedOut) { try await task2.value }

        #expect(outbox.isPaused)
        #expect(outbox.pending.map(\.id) == [op1, op2])
        #expect(outbox.pending.allSatisfy { $0.status == .paused })
        #expect(FileManager.default.fileExists(atPath: storage.recordURL(for: op1).path(percentEncoded: false)))
        #expect(FileManager.default.fileExists(atPath: storage.recordURL(for: op2).path(percentEncoded: false)))
        // op2 was never attempted while paused.
        #expect(await service.calls.count == 1)

        // Sign back in and resume.
        await service.setSubmitHandler { request, conversation, _ in
            OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        }
        outbox.resume()
        #expect(!outbox.isPaused)
        await outbox.waitUntilIdle()

        #expect(outbox.pending.isEmpty)
        let body1 = try JSONEncoder.cloudSWE.encode(req1)
        let body2 = try JSONEncoder.cloudSWE.encode(req2)
        #expect(await service.calls == [
            .submitMessage(operationId: op1, conversation: conversationA, body: body1),
            .submitMessage(operationId: op1, conversation: conversationA, body: body1),
            .submitMessage(operationId: op2, conversation: conversationA, body: body2),
        ])
    }

    @Test("An explicit sign-out drops everything unsent, tells every waiter, and sends nothing more")
    func discardAllStopsTheOutbox() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let storage = OutboxStorage(directory: dir)
        let backoff = AsyncGate()
        let sleeper = TestSleeper()
        await sleeper.setHook { _, _ in try await backoff.wait() }
        // Offline: every send gets no answer, so the worker sleeps in backoff between attempts.
        let service = OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.noAnswer })
        let outbox = Outbox(service: service, directory: dir, sleep: { try await sleeper.sleep($0) })
        let first = SubmitMessageRequest(operationId: .random(), mode: .steer, text: "First")
        let second = SubmitMessageRequest(operationId: .random(), mode: .steer, text: "Second")

        let sendingFirst = Task { try await outbox.send(first, to: conversationA) }
        let sendingSecond = Task { try await outbox.send(second, to: conversationB) }
        await backoff.waitUntilEntered()
        await yieldUntil { outbox.pending.count == 2 }

        outbox.discardAll()

        await #expect(throws: ServiceError.signedOut) { try await sendingFirst.value }
        await #expect(throws: ServiceError.signedOut) { try await sendingSecond.value }
        #expect(outbox.isPaused)
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(storage.loadAll().isEmpty)

        // A worker woken from its backoff finds nothing to send.
        let sent = await service.calls.count
        await backoff.release()
        await outbox.waitUntilIdle()
        for _ in 0..<50 { await Task.yield() }
        #expect(await service.calls.count == sent)

        // A later send under the old outbox is refused, not queued for the next account.
        await #expect(throws: ServiceError.signedOut) {
            try await outbox.send(SubmitMessageRequest(operationId: .random(), mode: .steer, text: "Late"), to: conversationA)
        }
        #expect(outbox.pending.isEmpty)
        #expect(storage.loadAll().isEmpty)
        outbox.resume()
        #expect(outbox.isPaused)
    }

    // MARK: - Duplicate enqueue & storage resilience

    @Test("Re-enqueuing the same operation ID with a different body fails with operation_conflict without altering the queued item")
    func duplicateOperationIDConflictDoesNotOverwrite() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let gate = AsyncGate()
        let service = OutboxTestService(onSubmit: { request, conversation, _ in
            try await gate.wait()
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })

        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let original = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Original")
        let conflicting = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Different")

        let first = Task { try await outbox.send(original, to: conversationA) }
        await gate.waitUntilEntered()

        do {
            _ = try await outbox.send(conflicting, to: conversationA)
            Issue.record("Expected operation_conflict")
        } catch let error as ServiceError {
            #expect(error.code == .operationConflict)
        }

        await gate.release()
        _ = try await first.value

        let calls = await service.calls
        #expect(calls == [
            .submitMessage(operationId: opID, conversation: conversationA, body: try JSONEncoder.cloudSWE.encode(original))
        ])
    }

    @Test("Re-enqueuing the same operation ID with the same body joins the pending item without sending twice")
    func duplicateOperationIDSameBodyJoinsPendingItem() async throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let opID = OperationID.random()
        let gate = AsyncGate()
        let service = OutboxTestService(onSubmit: { request, conversation, _ in
            try await gate.wait()
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })

        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let request = SubmitMessageRequest(operationId: opID, mode: .steer, text: "Same")

        let first = Task { try await outbox.send(request, to: conversationA) }
        await gate.waitUntilEntered()
        let second = Task { try await outbox.send(request, to: conversationA) }
        await Task.yield()

        #expect(outbox.pending(for: sessionA).count == 1)

        await gate.release()
        let receipt1 = try await first.value
        let receipt2 = try await second.value
        #expect(receipt1 == receipt2)
        #expect(await service.calls.count == 1)
    }

    @Test("Incomplete folders left by a crash before item.json are cleaned up on load")
    func incompleteFolderIsCleanedUpOnLoad() throws {
        let dir = try makeTempDir()
        defer { removeTempDir(dir) }

        let orphan = dir.appending(component: "orphan-op", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: orphan, withIntermediateDirectories: true)
        try Data([1, 2, 3]).write(to: orphan.appending(component: "partial.bin"))

        let storage = OutboxStorage(directory: dir)
        #expect(storage.loadAll().isEmpty)
        #expect(!FileManager.default.fileExists(atPath: orphan.path(percentEncoded: false)))
    }
}
