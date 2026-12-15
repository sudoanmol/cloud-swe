import Foundation
import Testing

@testable import CloudSWE

/// An edit's rewind and its new message are one outbox item: a kill between the two never cuts the conversation
/// without sending the message.
@Suite("Outbox: editing a message")
struct OutboxEditTests {
    private let chat = ConversationRef(
        session: SessionID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), conversation: ConversationID("1"))
    /// The conversation `OutboxTestService.sampleRewindReceipt` makes.
    private var rewound: ConversationRef { ConversationRef(session: chat.session, conversation: ConversationID("2")) }

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(component: "cloudswe-edit-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func rewind() -> RewindRequest {
        RewindRequest(operationId: .random(), before: EntryID("3"))
    }

    private func edited(_ text: String = "Add a dark mode.") -> SubmitMessageRequest {
        SubmitMessageRequest(operationId: .random(), mode: .reject, text: text)
    }

    @Test("Rewinds, tells the caller, then sends the edited message to the new conversation")
    func rewindsThenSends() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = OutboxTestService()
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let request = rewind()
        let message = edited()

        var told: [ConversationID] = []
        let receipt = try await outbox.rewind(request, in: chat, thenSend: message) { told.append($0.conversationId) }

        #expect(told == [rewound.conversation])
        #expect(receipt.operationId == message.operationId)
        #expect(receipt.conversationId == rewound.conversation)
        #expect(await service.calls == [
            .rewind(operationId: request.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(request)),
            .submitMessage(
                operationId: message.operationId, conversation: rewound, body: try JSONEncoder.cloudSWE.encode(message)),
        ])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("The rewind's answer is lost and the app dies: the next launch finishes the rewind, then sends the message once")
    func lostRewindAnswerThenRelaunch() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let request = rewind()
        let message = edited("Never lose this one")
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onRewind: { _, _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in })
        let editing = Task { [outbox1] in try await outbox1?.rewind(request, in: chat, thenSend: message) }
        await entered.waitUntilEntered()
        editing.cancel()
        _ = await editing.result
        outbox1 = nil

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        #expect(outbox2.pending.map(\.id) == [request.operationId])
        #expect(outbox2.pendingMessages(in: rewound).isEmpty)

        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(await service2.calls == [
            .rewind(operationId: request.operationId, conversation: chat, body: try JSONEncoder.cloudSWE.encode(request)),
            .submitMessage(
                operationId: message.operationId, conversation: rewound, body: try JSONEncoder.cloudSWE.encode(message)),
        ])
        #expect(outbox2.pending.isEmpty)
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("After the rewind's answer the saved record holds the message and its new conversation; a relaunch sends only the message")
    func killedBetweenRewindAndMessage() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let request = rewind()
        let message = edited()
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in })
        let editing = Task { [outbox1] in try await outbox1?.rewind(request, in: chat, thenSend: message) }
        await entered.waitUntilEntered()

        let saved = OutboxStorage(directory: dir).loadAll()
        #expect(saved.map(\.operationId) == [request.operationId])
        #expect(saved.first?.followUp?.operationId == message.operationId)
        #expect(saved.first?.followUp?.target == rewound)
        #expect(outbox1?.pendingMessages(in: rewound).map(\.id) == [request.operationId])

        editing.cancel()
        _ = await editing.result
        outbox1 = nil

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(await service2.calls == [
            .submitMessage(
                operationId: message.operationId, conversation: rewound, body: try JSONEncoder.cloudSWE.encode(message))
        ])
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("A refused rewind fails its message too, and the message is never sent")
    func refusedRewindFailsBoth() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let refusal = ServiceError.api(code: .known(.sessionNotIdle), message: "Wait for the agent.", status: 409)
        let service = OutboxTestService(onRewind: { _, _, _ in throw refusal })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }

        var told = false
        await #expect(throws: refusal) {
            try await outbox.rewind(rewind(), in: chat, thenSend: edited()) { _ in told = true }
        }
        await outbox.waitUntilIdle()
        #expect(!told)
        #expect(await service.calls.count == 1)
        #expect(outbox.pending.isEmpty)
        // Its caller heard, so nothing is handed back on top.
        #expect(returned.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }
}

/// A message refused for good with no caller to hear it, as after a relaunch, is handed back with its images.
@Suite("Outbox: handing back refused messages")
struct OutboxReturnTests {
    private let chat = ConversationRef(
        session: SessionID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa"), conversation: ConversationID("1"))
    private let refusal = ServiceError.api(
        code: .known(.conversationNotActive), message: "This conversation was rewound.", status: 409)

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(component: "cloudswe-return-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    /// Leaves a message on disk the way a 401 does, and drops that outbox.
    private func leaveUnsent(_ message: SubmitMessageRequest, images: [OutboxImage], in dir: URL) async {
        var outbox: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }), directory: dir,
            sleep: { _ in })
        await #expect(throws: ServiceError.signedOut) {
            try await outbox?.send(message, images: images, to: chat)
        }
        outbox = nil
    }

    @Test("A relaunch resends a message, the server refuses it: it is handed back with its images")
    func relaunchedRefusalIsHandedBack() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let image = OutboxImage(id: .random(), model: OutboxImageFile(data: Data([1, 2, 3]), mediaType: .png))
        let message = SubmitMessageRequest(
            operationId: .random(), mode: .reject, text: "Fix the header", attachments: [image.id])
        await leaveUnsent(message, images: [image], in: dir)

        let refusal = self.refusal
        let outbox = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw refusal }), directory: dir, sleep: { _ in })
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }
        outbox.resume()
        await outbox.waitUntilIdle()

        #expect(returned.count == 1)
        #expect(returned.first?.session == chat.session)
        #expect(returned.first?.message == message)
        #expect(returned.first?.images == [image])
        #expect(returned.first?.error == refusal)
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("A refusal its caller hears is not handed back as well")
    func heardRefusalIsNotHandedBack() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let refusal = self.refusal
        let outbox = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in throw refusal }), directory: dir, sleep: { _ in })
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }

        await #expect(throws: refusal) {
            try await outbox.send(SubmitMessageRequest(operationId: .random(), mode: .reject, text: "Hi"), to: chat)
        }
        await outbox.waitUntilIdle()
        #expect(returned.isEmpty)
    }
}
