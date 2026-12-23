import Foundation
import Testing
import os

@testable import CloudSWE

/// An edit's rewind and its new message are one outbox item: a kill between the two never cuts the conversation
/// without sending the message.
@Suite("Outbox: editing a message")
struct OutboxEditTests {
    private let folder = TemporaryFolder()
    private let rewind = RewindRequest(operationId: .random(), before: EntryID("3"))
    private let edited = SubmitMessageRequest.new("Add a dark mode.")

    @Test("Rewinds, tells the caller, then sends the edited message to the new conversation")
    func rewindsThenSends() async throws {
        let service = OutboxTestService()
        let outbox = folder.outbox(service)

        var told: [ConversationID] = []
        let receipt = try await outbox.rewind(rewind, in: .testChat, thenSend: edited) {
            told.append($0.conversationId)
        }

        #expect(told == [ConversationRef.rewoundTestChat.conversation])
        #expect(receipt.operationId == edited.operationId)
        #expect(receipt.conversationId == ConversationRef.rewoundTestChat.conversation)
        #expect(await service.calls == [
            .rewind(rewind, in: .testChat), .submitMessage(edited, to: .rewoundTestChat),
        ])
        #expect(outbox.pending.isEmpty)
        await outbox.waitUntilIdle()
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("The rewind's answer is lost and the app dies: the next launch finishes the rewind, then sends the message once")
    func lostRewindAnswerThenRelaunch() async throws {
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onRewind: { _, _, _ in try await answer() })
        } sending: {
            try await $0.rewind(rewind, in: .testChat, thenSend: edited)
        }

        let service = OutboxTestService()
        let outbox = folder.outbox(service)
        #expect(outbox.pending.map(\.id) == [rewind.operationId])
        #expect(outbox.pendingMessages(in: .rewoundTestChat).isEmpty)

        outbox.resume()
        await outbox.waitUntilIdle()
        #expect(await service.calls == [
            .rewind(rewind, in: .testChat), .submitMessage(edited, to: .rewoundTestChat),
        ])
        #expect(outbox.pending.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("After the rewind's answer the saved record holds the message and its new conversation; a relaunch sends only the message")
    func killedBetweenRewindAndMessage() async throws {
        await folder.launchKilledMidCall { answer in
            OutboxTestService(onSubmit: { _, _, _ in try await answer() })
        } look: { outbox in
            let saved = folder.storage.loadAll()
            #expect(saved.map(\.id) == [rewind.operationId])
            #expect(saved.first?.message == edited)
            #expect(saved.first?.target == .rewoundTestChat)
            #expect(outbox.pendingMessages(in: .rewoundTestChat).map(\.id) == [rewind.operationId])
        } sending: {
            try await $0.rewind(rewind, in: .testChat, thenSend: edited)
        }

        let service = OutboxTestService()
        await folder.relaunch(service)
        #expect(await service.calls == [.submitMessage(edited, to: .rewoundTestChat)])
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("A refused rewind fails its message too, and the message is never sent")
    func refusedRewindFailsBoth() async throws {
        let refusal = ServiceError.refusal(.sessionNotIdle)
        let service = OutboxTestService(onRewind: { _, _, _ in throw refusal })
        let outbox = folder.outbox(service)
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }

        var told = false
        await #expect(throws: refusal) {
            try await outbox.rewind(rewind, in: .testChat, thenSend: edited) { _ in told = true }
        }
        await outbox.waitUntilIdle()
        #expect(!told)
        #expect(await service.calls.count == 1)
        #expect(outbox.pending.isEmpty)
        // Its caller heard, so nothing is handed back on top.
        #expect(returned.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("An edit tried again under its rewind's ID, while the refused one is still leaving the disk, stays saved")
    func aRetriedEditOutlivesTheRefusedOnesRemoval() async throws {
        let network = SampleGate()
        let retried = SampleGate()
        let disk = SampleGate()
        let diskIsSlow = OSAllocatedUnfairLock(initialState: false)
        let refusal = ServiceError.refusal(.sessionNotIdle)
        let service = OutboxTestService(onRewind: { request, _, attempt in
            if attempt == 1 {
                try await network.pass()
                throw refusal
            }
            try await retried.pass()
            return OutboxTestService.receipt(for: request)
        })
        let outbox = Outbox(
            service: service, directory: folder.url, sleep: { _ in },
            beforeWrite: { if diskIsSlow.withLock({ $0 }) { try? await disk.pass() } })

        // The composer keeps one rewind ID for the message being edited, and makes a new ID for each message.
        let first = Task { try await outbox.rewind(rewind, in: .testChat, thenSend: .new("First try")) }
        await network.arrived()
        diskIsSlow.withLock { $0 = true }
        network.release()
        await disk.arrived()
        // The refused item's removal is waiting on the disk when the same rewind is asked for again.
        let second = Task { try await outbox.rewind(rewind, in: .testChat, thenSend: .new("Second try")) }
        for _ in 0..<50 { await Task.yield() }
        diskIsSlow.withLock { $0 = false }
        disk.release()
        await #expect(throws: refusal) { try await first.value }

        await retried.arrived()
        // In flight: a kill now must find the second try on disk, not removed by the first one's cleanup.
        #expect(folder.storage.loadAll().map(\.id) == [rewind.operationId])
        #expect(outbox.pending.count == 1)
        retried.release()
        #expect(try await second.value.conversationId == ConversationRef.rewoundTestChat.conversation)
        await outbox.waitUntilIdle()
        #expect(folder.storage.loadAll().isEmpty)
    }
}

/// A message refused for good with no caller to hear it, as after a relaunch, is handed back with its images.
@Suite("Outbox: handing back refused messages")
struct OutboxReturnTests {
    private let folder = TemporaryFolder()
    private let refusal = ServiceError.refusal(.conversationNotActive)

    @Test("A relaunch resends a message, the server refuses it: it is handed back with its images")
    func relaunchedRefusalIsHandedBack() async throws {
        let image = OutboxImage.dot
        let message = SubmitMessageRequest.new(attachments: [image.id])
        await folder.launchSignedOut(sending: message, images: [image])

        var returned: [OutboxReturned] = []
        let outbox = await folder.relaunch(OutboxTestService(onSubmit: { [refusal] _, _, _ in throw refusal })) {
            returned.append($0)
        }

        #expect(returned.count == 1)
        #expect(returned.first?.session == ConversationRef.testChat.session)
        #expect(returned.first?.message == message)
        #expect(returned.first?.images == [image])
        #expect(returned.first?.error == refusal)
        #expect(outbox.pending.isEmpty)
        #expect(folder.storage.loadAll().isEmpty)
    }

    @Test("A refusal its caller hears is not handed back as well")
    func heardRefusalIsNotHandedBack() async throws {
        let outbox = folder.outbox(OutboxTestService(onSubmit: { [refusal] _, _, _ in throw refusal }))
        var returned: [OutboxReturned] = []
        outbox.onReturned = { returned.append($0) }

        await #expect(throws: refusal) { try await outbox.send(.new(), to: .testChat) }
        await outbox.waitUntilIdle()
        #expect(returned.isEmpty)
    }
}
