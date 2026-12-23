import Foundation
import Testing

@testable import CloudSWE

/// Records the waits between tries, and ends each at once, or when `gate` lets it.
actor TestSleeper {
    private(set) var delays: [Duration] = []
    private let gate: SampleGate?

    init(gate: SampleGate? = nil) { self.gate = gate }

    func sleep(_ duration: Duration) async throws {
        delays.append(duration)
        try await gate?.pass()
    }
}

nonisolated extension ConversationRef {
    static let testChat = ConversationRef(session: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", conversation: "1")
    /// What `testChat` is after a rewind.
    static let rewoundTestChat = ConversationRef(session: testChat.session, conversation: "2")
    static let otherTestChat = ConversationRef(session: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb", conversation: "1")
}

nonisolated extension SubmitMessageRequest {
    /// A message under an ID of its own.
    static func new(
        _ text: String = "Fix the header", mode: MessageMode = .reject, attachments: [AttachmentID]? = nil
    ) -> SubmitMessageRequest {
        SubmitMessageRequest(operationId: .random(), mode: mode, text: text, attachments: attachments)
    }
}

nonisolated extension OutboxImage {
    /// A few bytes said to be a PNG, for a test that only sends them.
    static let dot = OutboxImage(id: "dot", model: OutboxImageFile(data: Data([1, 2, 3]), mediaType: .png))
}

/// The app launched on one outbox folder, again and again.
extension TemporaryFolder {
    var storage: OutboxStorage { OutboxStorage(directory: url) }

    /// One launch's outbox. Tries follow each other at once unless a sleeper says otherwise.
    func outbox(_ service: OutboxTestService, sleeper: TestSleeper = TestSleeper()) -> Outbox {
        Outbox(service: service, directory: url, sleep: { try await sleeper.sleep($0) })
    }

    /// The next launch, once it has sent what the last one left.
    @discardableResult
    func relaunch(
        _ service: OutboxTestService, returned: @escaping (OutboxReturned) -> Void = { _ in }
    ) async -> Outbox {
        let outbox = outbox(service)
        outbox.onReturned = returned
        outbox.resume()
        await outbox.waitUntilIdle()
        return outbox
    }

    /// A launch whose sign-in the server refuses, so the message stays on disk.
    func launchSignedOut(
        sending message: SubmitMessageRequest, images: [OutboxImage] = [], to chat: ConversationRef = .testChat
    ) async {
        let outbox = outbox(OutboxTestService(onSubmit: { _, _, _ in throw ServiceError.signedOut }))
        await #expect(throws: ServiceError.signedOut) { try await outbox.send(message, images: images, to: chat) }
    }

    /// Whether anything of an item is still on disk.
    func holds(_ id: OperationID) -> Bool {
        FileManager.default.fileExists(atPath: storage.itemDirectory(for: id).path(percentEncoded: false))
    }

    /// A launch that dies with a call on its way. `service` says which call by making it wait for `answer`, which never
    /// comes. `look` sees the outbox just before.
    func launchKilledMidCall(
        _ service: (_ answer: @escaping @Sendable () async throws -> Never) -> OutboxTestService,
        look: (Outbox) -> Void = { _ in }, sending: @escaping (Outbox) async throws -> Void
    ) async {
        let call = SampleGate()
        var outbox: Outbox? = self.outbox(service {
            try await call.pass()
            throw ServiceError.noAnswer
        })
        weak let released = outbox
        let task = Task { [outbox] in
            if let outbox { try await sending(outbox) }
        }
        await call.arrived()
        if let outbox { look(outbox) }
        task.cancel()
        _ = await task.result
        outbox = nil
        #expect(released == nil)
    }
}
