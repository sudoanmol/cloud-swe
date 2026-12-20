import Foundation
import Testing

@testable import CloudSWE

/// "Steer now" on a queued message is one outbox item: the cancel that withdraws it, then its steer. A kill between
/// the two never leaves the message withdrawn and unsent.
@Suite("Outbox: steering a queued message now")
struct OutboxSteerNowTests {
    private let chat = ConversationRef(
        session: SessionID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), conversation: ConversationID("1"))
    private let queued = RestoredMessage(
        operationId: OperationID("queued-1"), mode: .known(.followUp), text: "Then run the full suite.",
        attachments: [AttachmentID("image-1")])

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(component: "cloudswe-steer-now-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func cancel() -> CancelRunRequest {
        CancelRunRequest(operationId: .random(), runId: RunID("run-queued"))
    }

    private func steer() -> SubmitMessageRequest {
        SubmitMessageRequest(
            operationId: .random(), mode: .steer, text: queued.text, attachments: queued.attachments)
    }

    /// The server gives the queued message back.
    private static func withdrawing(_ message: RestoredMessage) -> OutboxTestService.CancelHandler {
        { request, conversation, _ in
            OutboxTestService.sampleCancelResponse(for: request, in: conversation, restoredMessages: [message])
        }
    }

    @Test("Cancels, tells the caller, then sends the steer to the same conversation")
    func cancelsThenSteers() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = OutboxTestService(onCancel: Self.withdrawing(queued))
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let request = cancel()
        let message = steer()

        var told: [OperationID] = []
        let receipt = try await outbox.steerNow(
            cancelling: request, queued: queued.operationId, in: chat, thenSend: message
        ) { told.append(contentsOf: $0.restoredMessages.map(\.operationId)) }

        #expect(told == [queued.operationId])
        #expect(receipt?.operationId == message.operationId)
        #expect(await service.calls == [
            .cancelRun(operationId: request.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(request)),
            .submitMessage(
                operationId: message.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(message)),
        ])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("The app dies after the cancel's answer: the saved record holds the steer, and a relaunch sends only it, once")
    func killedBetweenCancelAndSteer() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let request = cancel()
        let message = steer()
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(
                onSubmit: { _, _, _ in
                    try await entered.wait()
                    throw ServiceError.noAnswer
                },
                onCancel: Self.withdrawing(queued)),
            directory: dir,
            sleep: { _ in })
        let steering = Task { [outbox1, queued, chat] in
            try await outbox1?.steerNow(cancelling: request, queued: queued.operationId, in: chat, thenSend: message)
        }
        await entered.waitUntilEntered()

        let saved = OutboxStorage(directory: dir).loadAll()
        #expect(saved.map(\.operationId) == [request.operationId])
        if case .steerNow(let payload) = saved.first?.payload {
            #expect(payload.messageId == message.operationId)
            #expect(payload.queued == queued.operationId)
            #expect(payload.conversation == chat)
            #expect(payload.phase == .sendingSteer)
        } else {
            Issue.record("Expected a steerNow record")
        }

        steering.cancel()
        _ = await steering.result
        outbox1 = nil

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        guard case .steerNow(_, _, let held, let heldMessage, true) = outbox2.pending.first?.kind else {
            Issue.record("The relaunched outbox lost the steer")
            return
        }
        #expect(held == queued.operationId)
        #expect(heldMessage == message)
        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(await service2.calls == [
            .submitMessage(
                operationId: message.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(message))
        ])
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("The cancel's answer is lost and the app dies: the next launch repeats the cancel, then steers once")
    func lostCancelAnswerThenRelaunch() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let request = cancel()
        let message = steer()
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onCancel: { _, _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in })
        let steering = Task { [outbox1, queued, chat] in
            try await outbox1?.steerNow(cancelling: request, queued: queued.operationId, in: chat, thenSend: message)
        }
        await entered.waitUntilEntered()
        steering.cancel()
        _ = await steering.result
        outbox1 = nil

        let service2 = OutboxTestService(onCancel: Self.withdrawing(queued))
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(await service2.calls == [
            .cancelRun(operationId: request.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(request)),
            .submitMessage(
                operationId: message.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(message)),
        ])
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("Its turn started first (run_not_active): the steer is dropped, nothing is sent and nothing comes back")
    func runNotActiveDropsTheSteer() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let refusal = ServiceError.api(code: .known(.runNotActive), message: "That run already ended.", status: 409)
        let service = OutboxTestService(onCancel: { _, _, _ in throw refusal })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }

        await #expect(throws: refusal) {
            try await outbox.steerNow(cancelling: cancel(), queued: queued.operationId, in: chat, thenSend: steer())
        }
        await outbox.waitUntilIdle()
        #expect(await service.calls.count == 1)
        #expect(outbox.pending.isEmpty)
        #expect(returned.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("A relaunched cancel refused with run_not_active hands nothing back")
    func relaunchedRunNotActiveHandsNothingBack() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onCancel: { _, _, _ in throw ServiceError.signedOut }), directory: dir,
            sleep: { _ in })
        await #expect(throws: ServiceError.signedOut) {
            try await outbox1?.steerNow(cancelling: cancel(), queued: queued.operationId, in: chat, thenSend: steer())
        }
        outbox1 = nil

        let refusal = ServiceError.api(code: .known(.runNotActive), message: "That run already ended.", status: 409)
        let service2 = OutboxTestService(onCancel: { _, _, _ in throw refusal })
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        var returned: [OutboxReturned] = []
        outbox2.onReturned = { returned.append($0) }
        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(await service2.calls.count == 1)
        #expect(returned.isEmpty)
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("A cancel that gives back something else withdrew nothing of this message: nothing is sent")
    func cancelWithoutTheQueuedMessageSendsNothing() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = OutboxTestService()
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })

        let receipt = try await outbox.steerNow(
            cancelling: cancel(), queued: queued.operationId, in: chat, thenSend: steer())
        await outbox.waitUntilIdle()
        #expect(receipt == nil)
        #expect(await service.calls.count == 1)
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("A relaunch sends the steer and the server refuses it: it is handed back to its chat, images by ID")
    func relaunchedRefusedSteerIsHandedBack() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let message = steer()
        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(
                onSubmit: { _, _, _ in throw ServiceError.signedOut }, onCancel: Self.withdrawing(queued)),
            directory: dir, sleep: { _ in })
        await #expect(throws: ServiceError.signedOut) {
            try await outbox1?.steerNow(cancelling: cancel(), queued: queued.operationId, in: chat, thenSend: message)
        }
        outbox1 = nil

        let refusal = ServiceError.api(code: .known(.inputQueueFull), message: "Too many messages wait.", status: 409)
        let outbox2 = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw refusal }), directory: dir, sleep: { _ in })
        var returned: [OutboxReturned] = []
        outbox2.onReturned = { returned.append($0) }
        outbox2.resume()
        await outbox2.waitUntilIdle()

        #expect(returned.count == 1)
        #expect(returned.first?.session == chat.session)
        #expect(returned.first?.message == message)
        #expect(returned.first?.message.attachments == queued.attachments)
        #expect(returned.first?.images.isEmpty == true)
        #expect(returned.first?.error == refusal)
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }
}
