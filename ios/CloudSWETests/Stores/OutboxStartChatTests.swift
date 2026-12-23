import Foundation
import Testing

@testable import CloudSWE

/// A new chat and its first message are one outbox item: a kill between the creation and the message never loses
/// the message, and never makes a second chat.
@Suite("Outbox: starting a chat")
struct OutboxStartChatTests {
    private let folder = TemporaryFolder()
    /// The chat every creation makes.
    private let created = OutboxTestService.conversation
    // Template and model left out on purpose: a retry must leave them out too.
    private let create = CreateSessionRequest(operationId: .random(), environment: "staging")
    private let first = SubmitMessageRequest.new("Add a retry.")

    @Test("Creates the chat, tells the caller, then sends the first message to it")
    func createsThenSends() async throws {
        let service = OutboxTestService()
        let outbox = folder.outbox(service)

        var told: [SessionID] = []
        let receipt = try await outbox.startChat(create, firstMessage: first) { told.append($0.session.id) }

        #expect(told == [created.session])
        #expect(receipt.operationId == first.operationId)
        #expect(receipt.conversationId == created.conversation)
        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [.createSession(create), .submitMessage(first, to: created)])
        await outbox.waitUntilIdle()
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("Killed after the chat was created: the next launch sends only the message, under its operation ID")
    func killedBetweenCreationAndMessage() async throws {
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onSubmit: { _, _, _ in try await answer() })
        } sending: {
            try await $0.startChat(create, firstMessage: first)
        }

        let service = OutboxTestService()
        let outbox = folder.outbox(service)
        #expect(outbox.pending.map(\.id) == [create.operationId])
        #expect(outbox.pendingMessages(in: created).map(\.id) == [create.operationId])

        outbox.resume()
        await outbox.waitUntilIdle()
        #expect(outbox.pending.isEmpty)
        #expect(await service.calls == [.submitMessage(first, to: created)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("Killed while the chat was being created: the next launch repeats the creation as first sent, then sends")
    func killedDuringCreation() async throws {
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onCreate: { _, _ in try await answer() })
        } sending: {
            try await $0.startChat(create, firstMessage: first)
        }

        let service = OutboxTestService()
        await folder.relaunch(service)
        #expect(await service.calls == [.createSession(create), .submitMessage(first, to: created)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("A refused creation fails the first message too, and sends nothing more")
    func refusedCreationFailsBoth() async throws {
        let refusal = ServiceError.refusal(.sandboxLimitReached)
        let service = OutboxTestService(onCreate: { _, _ in throw refusal })
        let outbox = folder.outbox(service)

        var told = false
        await #expect(throws: refusal) {
            try await outbox.startChat(create, firstMessage: first) { _ in told = true }
        }
        #expect(!told)
        #expect(outbox.pending.isEmpty)
        #expect(await service.calls.count == 1)
    }

    private struct Unreadable: Error {}

    @Test("A refused first message leaves the chat created and says why", arguments: [
        (ServiceError.api(code: .known(.modelUnavailable), message: "No model.", status: 503) as any Error,
         ServiceError.api(code: .known(.modelUnavailable), message: "No model.", status: 503)),
        // An error nobody expects still answers whoever waits.
        (Unreadable(), .badAnswer(status: 0)),
    ])
    func refusedMessageAfterCreation(thrown: any Error, heard: ServiceError) async throws {
        let outbox = folder.outbox(OutboxTestService(onSubmit: { _, _, _ in throw thrown }))

        var told: [SessionID] = []
        await #expect(throws: heard) {
            try await outbox.startChat(create, firstMessage: first) { told.append($0.session.id) }
        }
        #expect(told == [created.session])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("The first message's images go to the new chat, after its creation and before the message")
    func imagesWaitForTheSession() async throws {
        let service = OutboxTestService()
        let image = OutboxImage.dot
        let first = SubmitMessageRequest.new(attachments: [image.id])

        try await folder.outbox(service).startChat(create, firstMessage: first, images: [image])

        #expect(await service.calls == [
            .createSession(create), .upload(image.id, image.model, in: created.session),
            .submitMessage(first, to: created),
        ])
    }

    @Test("A later message to the new chat waits behind its first message")
    func laterMessagesWaitBehindTheFirst() async throws {
        let gate = SampleGate()
        let service = OutboxTestService(holdingMessagesAt: gate)
        let outbox = folder.outbox(service)
        let second = SubmitMessageRequest.new("Second", mode: .steer)

        let starting = Task { try await outbox.startChat(create, firstMessage: first) }
        await gate.arrived()
        let sending = Task { try await outbox.send(second, to: created) }
        await Task.yield()
        gate.release()
        _ = try await starting.value
        _ = try await sending.value

        #expect(await service.calls == [
            .createSession(create), .submitMessage(first, to: created), .submitMessage(second, to: created),
        ])
    }
}
