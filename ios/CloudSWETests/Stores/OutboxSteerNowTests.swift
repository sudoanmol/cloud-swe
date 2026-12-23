import Foundation
import Testing

@testable import CloudSWE

/// "Steer now" on a queued message is one outbox item: the cancel that withdraws it, then its steer. A kill between
/// the two never leaves the message withdrawn and unsent.
@Suite("Outbox: steering a queued message now")
struct OutboxSteerNowTests {
    private let folder = TemporaryFolder()
    private let queued = RestoredMessage(
        operationId: OperationID("queued-1"), mode: .known(.followUp), text: "Then run the full suite.",
        attachments: [AttachmentID("image-1")])
    private let cancel = CancelRunRequest(operationId: .random(), runId: RunID("run-queued"))
    private let steer = SubmitMessageRequest.new(
        "Then run the full suite.", mode: .steer, attachments: [AttachmentID("image-1")])

    /// The server gives the queued message back.
    private var withdraws: OutboxTestService.CancelHandler {
        { [queued] request, conversation, _ in
            OutboxTestService.answer(to: request, in: conversation, restoring: [queued])
        }
    }

    @discardableResult
    private func steerNow(
        _ outbox: Outbox, cancelled: @escaping (CancelRunResponse) -> Void = { _ in }
    ) async throws -> OperationReceipt? {
        try await outbox.steerNow(
            cancelling: cancel, queued: queued.operationId, in: .testChat, thenSend: steer, cancelled: cancelled)
    }

    @Test("Cancels, tells the caller, then sends the steer to the same conversation")
    func cancelsThenSteers() async throws {
        let service = OutboxTestService(onCancel: withdraws)
        let outbox = folder.outbox(service)

        var told: [OperationID] = []
        let receipt = try await steerNow(outbox) { told.append(contentsOf: $0.restoredMessages.map(\.operationId)) }

        #expect(told == [queued.operationId])
        #expect(receipt?.operationId == steer.operationId)
        #expect(await service.calls == [.cancelRun(cancel, in: .testChat), .submitMessage(steer, to: .testChat)])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("The app dies after the cancel's answer: the saved record holds the steer, and a relaunch sends only it, once")
    func killedBetweenCancelAndSteer() async throws {
        var saved: [OutboxItem] = []
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onSubmit: { _, _, _ in try await answer() }, onCancel: withdraws)
        } look: { _ in
            saved = folder.storage.loadAll()
        } sending: {
            try await steerNow($0)
        }
        #expect(saved.map(\.id) == [cancel.operationId])
        #expect(saved.first?.message == steer)
        #expect(saved.first?.withdrawing == queued.operationId)
        #expect(saved.first?.target == .testChat)

        let service = OutboxTestService()
        let outbox = folder.outbox(service)
        #expect(outbox.pending == saved)
        outbox.resume()
        await outbox.waitUntilIdle()
        #expect(await service.calls == [.submitMessage(steer, to: .testChat)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("The cancel's answer is lost and the app dies: the next launch repeats the cancel, then steers once")
    func lostCancelAnswerThenRelaunch() async throws {
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onCancel: { _, _, _ in try await answer() })
        } sending: {
            try await steerNow($0)
        }

        let service = OutboxTestService(onCancel: withdraws)
        await folder.relaunch(service)
        #expect(await service.calls == [.cancelRun(cancel, in: .testChat), .submitMessage(steer, to: .testChat)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("Its turn started first (run_not_active): the steer is dropped, nothing is sent and nothing comes back")
    func runNotActiveDropsTheSteer() async throws {
        let refusal = ServiceError.refusal(.runNotActive)
        let service = OutboxTestService(onCancel: { _, _, _ in throw refusal })
        let outbox = folder.outbox(service)
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }

        await #expect(throws: refusal) { try await steerNow(outbox) }
        await outbox.waitUntilIdle()
        #expect(await service.calls.count == 1)
        #expect(outbox.pending.isEmpty)
        #expect(returned.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("A relaunched cancel refused with run_not_active hands nothing back")
    func relaunchedRunNotActiveHandsNothingBack() async throws {
        var paused: Outbox? = folder.outbox(OutboxTestService(onCancel: { _, _, _ in throw ServiceError.signedOut }))
        await #expect(throws: ServiceError.signedOut) { try await steerNow(#require(paused)) }
        paused = nil

        let service = OutboxTestService(onCancel: { _, _, _ in throw ServiceError.refusal(.runNotActive) })
        var returned: [OutboxReturned] = []
        await folder.relaunch(service) { returned.append($0) }
        #expect(await service.calls.count == 1)
        #expect(returned.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("A cancel that gives back something else withdrew nothing of this message: nothing is sent")
    func cancelWithoutTheQueuedMessageSendsNothing() async throws {
        let service = OutboxTestService()
        let outbox = folder.outbox(service)

        #expect(try await steerNow(outbox) == nil)
        await outbox.waitUntilIdle()
        #expect(await service.calls.count == 1)
        #expect(outbox.pending.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("A relaunch sends the steer and the server refuses it: it is handed back to its chat, images by ID")
    func relaunchedRefusedSteerIsHandedBack() async throws {
        var paused: Outbox? = folder.outbox(
            OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }, onCancel: withdraws))
        await #expect(throws: ServiceError.signedOut) { try await steerNow(#require(paused)) }
        paused = nil

        let refusal = ServiceError.refusal(.inputQueueFull)
        var returned: [OutboxReturned] = []
        await folder.relaunch(OutboxTestService(onSubmit: { _, _, _ in throw refusal })) { returned.append($0) }

        #expect(returned.count == 1)
        #expect(returned.first?.session == ConversationRef.testChat.session)
        #expect(returned.first?.message == steer)
        #expect(returned.first?.message.attachments == queued.attachments)
        #expect(returned.first?.images.isEmpty == true)
        #expect(returned.first?.error == refusal)
        #expect(folder.storage.loadAll().isEmpty)
    }
}
