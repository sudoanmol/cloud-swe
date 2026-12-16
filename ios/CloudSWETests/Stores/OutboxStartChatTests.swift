import Foundation
import Testing

@testable import CloudSWE

/// A new chat and its first message are one outbox item: a kill between the creation and the message never loses
/// the message, and never makes a second chat.
@Suite("Outbox: starting a chat")
struct OutboxStartChatTests {
    /// The session `OutboxTestService.sampleCreateResponse` answers with, and its first conversation.
    private let created = ConversationRef(
        session: OutboxTestService.sampleSession().id, conversation: OutboxTestService.sampleSession().activeConversationId)

    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(component: "cloudswe-start-chat-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func request() -> CreateSessionRequest {
        // Template and model left out on purpose: a retry must leave them out too.
        CreateSessionRequest(operationId: .random(), environment: "staging")
    }

    private func message(_ text: String = "Add a retry.") -> SubmitMessageRequest {
        SubmitMessageRequest(operationId: .random(), mode: .reject, text: text)
    }

    @Test("Creates the chat, tells the caller, then sends the first message to it")
    func createsThenSends() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = OutboxTestService()
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let create = request()
        let first = message()

        var told: [SessionID] = []
        let receipt = try await outbox.startChat(create, firstMessage: first) { told.append($0.session.id) }

        #expect(told == [created.session])
        #expect(receipt.operationId == first.operationId)
        #expect(receipt.conversationId == created.conversation)
        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [
            .createSession(operationId: create.operationId, body: try JSONEncoder.cloudSWE.encode(create)),
            .submitMessage(
                operationId: first.operationId, conversation: created, body: try JSONEncoder.cloudSWE.encode(first)),
        ])
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("Killed after the chat was created: the next launch sends only the message, under its operation ID")
    func killedBetweenCreationAndMessage() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let create = request()
        let first = message("Never lose this one")
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onSubmit: { _, _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in })
        let starting = Task { [outbox1] in try await outbox1?.startChat(create, firstMessage: first) }
        await entered.waitUntilEntered()

        // The app is killed while the message is on its way.
        weak let released = outbox1
        starting.cancel()
        _ = await starting.result
        outbox1 = nil
        #expect(released == nil)

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        #expect(outbox2.pending.map(\.id) == [create.operationId])
        #expect(outbox2.pendingMessages(in: created).map(\.id) == [create.operationId])

        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(outbox2.pending.isEmpty)
        #expect(await service2.calls == [
            .submitMessage(
                operationId: first.operationId, conversation: created, body: try JSONEncoder.cloudSWE.encode(first))
        ])
        let receipt = OutboxTestService.sampleReceipt(for: first.operationId, in: created)
        #expect(outbox2.recentEvents == [
            OutboxEvent(id: first.operationId, sessionID: created.session, outcome: .succeeded(.submittedMessage(receipt)))
        ])
    }

    @Test("Killed while the chat was being created: the next launch repeats the creation as first sent, then sends")
    func killedDuringCreation() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let create = request()
        let first = message()
        let entered = AsyncGate()

        var outbox1: Outbox? = Outbox(
            service: OutboxTestService(onCreate: { _, _ in
                try await entered.wait()
                throw ServiceError.noAnswer
            }),
            directory: dir,
            sleep: { _ in })
        let starting = Task { [outbox1] in try await outbox1?.startChat(create, firstMessage: first) }
        await entered.waitUntilEntered()
        starting.cancel()
        _ = await starting.result
        outbox1 = nil

        let service2 = OutboxTestService()
        let outbox2 = Outbox(service: service2, directory: dir, sleep: { _ in })
        outbox2.resume()
        await outbox2.waitUntilIdle()
        #expect(await service2.calls == [
            .createSession(operationId: create.operationId, body: try JSONEncoder.cloudSWE.encode(create)),
            .submitMessage(
                operationId: first.operationId, conversation: created, body: try JSONEncoder.cloudSWE.encode(first)),
        ])
        await outbox2.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("A refused creation fails the first message too, and sends nothing more")
    func refusedCreationFailsBoth() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let refusal = ServiceError.api(code: .known(.sandboxLimitReached), message: "Too many sandboxes.", status: 409)
        let service = OutboxTestService(onCreate: { _, _ in throw refusal })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let first = message()

        var told = false
        await #expect(throws: refusal) {
            try await outbox.startChat(request(), firstMessage: first) { _ in told = true }
        }
        #expect(!told)
        #expect(outbox.pending.isEmpty)
        #expect(await service.calls.count == 1)
        #expect(outbox.recentEvents.map(\.id).contains(first.operationId))
    }

    @Test("A refused first message leaves the chat created and says why")
    func refusedMessageAfterCreation() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let refusal = ServiceError.api(code: .known(.modelUnavailable), message: "No model.", status: 503)
        let service = OutboxTestService(onSubmit: { _, _, _ in throw refusal })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })

        var told: [SessionID] = []
        await #expect(throws: refusal) {
            try await outbox.startChat(request(), firstMessage: message()) { told.append($0.session.id) }
        }
        #expect(told == [created.session])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
    }

    @Test("An unexpected error after the chat was created still answers the first message's waiter")
    func unexpectedErrorAfterCreationAnswersTheMessage() async throws {
        struct Unreadable: Error {}
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = OutboxTestService(onSubmit: { _, _, _ in throw Unreadable() })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let first = message()

        var told: [SessionID] = []
        await #expect(throws: ServiceError.badAnswer(status: 0)) {
            try await outbox.startChat(request(), firstMessage: first) { told.append($0.session.id) }
        }
        #expect(told == [created.session])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
        #expect(outbox.recentEvents.last == OutboxEvent(
            id: first.operationId, sessionID: created.session, outcome: .failed(.badAnswer(status: 0))))
    }

    @Test("The first message's images go to the new chat, after its creation and before the message")
    func imagesWaitForTheSession() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let service = OutboxTestService()
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let image = OutboxImage(id: .random(), model: OutboxImageFile(data: Data([1, 2, 3]), mediaType: .png))
        let create = request()
        var first = message()
        first.attachments = [image.id]

        try await outbox.startChat(create, firstMessage: first, images: [image])

        let calls = await service.calls
        #expect(calls.count == 3)
        #expect(calls.first == .createSession(
            operationId: create.operationId, body: try JSONEncoder.cloudSWE.encode(create)))
        #expect(calls[1] == .uploadAttachment(OutboxTestService.RecordedUpload(
            id: image.id, session: created.session, data: image.model.data, mediaType: .png, original: false)))
        if case .submitMessage(let id, let conversation, _) = calls[2] {
            #expect(id == first.operationId)
            #expect(conversation == created)
        } else {
            Issue.record("The message wasn't last: \(calls[2])")
        }
    }

    @Test("A later message to the new chat waits behind its first message")
    func laterMessagesWaitBehindTheFirst() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let gate = AsyncGate()
        let service = OutboxTestService(onSubmit: { request, conversation, attempt in
            if attempt == 1 { try await gate.wait() }
            return OutboxTestService.sampleReceipt(for: request.operationId, in: conversation)
        })
        let outbox = Outbox(service: service, directory: dir, sleep: { _ in })
        let first = message("First")
        let second = SubmitMessageRequest(operationId: .random(), mode: .steer, text: "Second")

        let starting = Task { try await outbox.startChat(request(), firstMessage: first) }
        await gate.waitUntilEntered()
        let sending = Task { try await outbox.send(second, to: created) }
        await Task.yield()
        await gate.release()
        _ = try await starting.value
        _ = try await sending.value

        let sent = await service.calls.compactMap { call -> OperationID? in
            if case .submitMessage(let id, _, _) = call { id } else { nil }
        }
        #expect(sent == [first.operationId, second.operationId])
    }
}
