import Foundation

/// One image of a message, before it is uploaded: the copy the model reads, and the full-size one if it is larger.
nonisolated struct OutboxImage: Hashable, Sendable, Identifiable {
    let id: AttachmentID
    let model: OutboxImageFile
    var original: OutboxImageFile?
}

nonisolated struct OutboxImageFile: Hashable, Sendable {
    let data: Data
    let mediaType: ImageMediaType
}

/// A message the server refused for good when no caller was waiting to hear it, such as one sent again after a
/// relaunch. It goes back to its chat's composer, as a refusal heard by its caller does.
nonisolated struct OutboxReturned: Sendable {
    let session: SessionID
    let message: SubmitMessageRequest
    /// The images it carried; empty when their files couldn't be read back.
    let images: [OutboxImage]
    let error: ServiceError
}

/// A request, a message, or a request with the message that goes once it is answered. The two are one item, saved
/// whole, so a kill in between never leaves an empty chat, a cut conversation or a withdrawn message without its new
/// message.
nonisolated struct OutboxItem: Codable, Hashable, Sendable, Identifiable {
    enum Request: Codable, Hashable, Sendable {
        case create(CreateSessionRequest)
        case rewind(RewindRequest, in: ConversationRef)
        /// `withdrawing` is the queued message a "Steer now" takes back; its steer goes only if the cancel returned it.
        case cancel(CancelRunRequest, in: ConversationRef, withdrawing: OperationID? = nil)
    }

    /// One image file to upload before the message.
    struct Upload: Codable, Hashable, Sendable {
        let image: AttachmentID
        let mediaType: ImageMediaType
        let original: Bool
        var isDone = false
    }

    /// The operation ID of the request, or of a message that goes alone.
    let id: OperationID
    let request: Request?
    let message: SubmitMessageRequest?
    /// Where the message goes. Nil until the request that comes first is answered.
    var target: ConversationRef?
    var uploads: [Upload]
    /// Its place among the items, oldest first.
    var sequence = 0

    /// Tries in a row that got no answer.
    var failures = 0
    /// Waiting to try again after one.
    var isRetrying = false
    var hasUploadedAgain = false

    private enum CodingKeys: CodingKey {
        case id, request, message, target, uploads, sequence
    }

    init(
        id: OperationID, request: Request? = nil, message: SubmitMessageRequest? = nil, images: [OutboxImage] = [],
        target: ConversationRef? = nil
    ) {
        self.id = id
        self.request = request
        self.message = message
        self.target = target
        uploads = images.flatMap { image in
            let model = Upload(image: image.id, mediaType: image.model.mediaType, original: false)
            let original = image.original.map { Upload(image: image.id, mediaType: $0.mediaType, original: true) }
            return [model] + (original.map { [$0] } ?? [])
        }
    }

    /// The conversation it is about now. Nil while its chat doesn't exist.
    var conversation: ConversationRef? {
        switch request {
        case _ where target != nil: target
        case .rewind(_, let conversation), .cancel(_, let conversation, _): conversation
        case .create, nil: nil
        }
    }

    /// Items of one chat go one at a time, in order.
    var lane: String { conversation?.session.rawValue ?? id.rawValue }

    /// An edit whose rewind isn't answered yet.
    var isGoingBack: Bool {
        if case .rewind = request { target == nil } else { false }
    }

    /// The queued message a "Steer now" takes back.
    var withdrawing: OperationID? {
        if case .cancel(_, _, let queued) = request { queued } else { nil }
    }

    /// An edit concerns the conversation it cut too, until the chat shows the new one.
    func concerns(_ conversation: ConversationRef) -> Bool {
        if case .rewind(_, conversation) = request { true } else { self.conversation == conversation }
    }

    var images: Int { uploads.count { !$0.original } }
    /// How many of its images the server has.
    var uploadedImages: Int { uploads.count { $0.isDone && !$0.original } }

    mutating func forgetFailures() {
        failures = 0
        isRetrying = false
    }
}

nonisolated extension OutboxItem {
    enum Answer: Sendable {
        case created(CreateSessionResponse)
        case rewound(RewindReceipt)
        case cancelled(CancelRunResponse)
        case sent(OperationReceipt)
    }

    enum Progress: Sendable {
        case uploaded(index: Int)
        /// `message` is where the item's message goes next. Nil ends the item.
        case answered(Answer, message: ConversationRef?)
    }

    /// Makes the item's next call: its request, then an upload at a time, then its message.
    func proceed(service: any CloudService, storage: OutboxStorage) async throws -> Progress {
        guard let target else { return try await answer(service) }
        if let index = uploads.firstIndex(where: { !$0.isDone }) {
            let upload = uploads[index]
            let file = try await storage.file(of: upload, in: id)
            _ = try await service.uploadAttachment(
                upload.image, in: target.session, data: file.data, mediaType: file.mediaType, original: upload.original)
            return .uploaded(index: index)
        }
        guard let message else { preconditionFailure("Only an item with a message has a target") }
        return .answered(.sent(try await service.submitMessage(message, to: target)), message: nil)
    }

    private func answer(_ service: any CloudService) async throws -> Progress {
        switch request {
        case .create(let create):
            let response = try await service.createSession(create)
            let session = response.session
            let created = ConversationRef(session: session.id, conversation: session.activeConversationId)
            return .answered(.created(response), message: created)
        case .rewind(let rewind, let conversation):
            let receipt = try await service.rewind(rewind, in: conversation)
            let rewound = ConversationRef(session: conversation.session, conversation: receipt.conversationId)
            return .answered(.rewound(receipt), message: rewound)
        case .cancel(let cancel, let conversation, let queued):
            let response = try await service.cancelRun(cancel, in: conversation)
            let isWithdrawn = response.restoredMessages.contains { $0.operationId == queued }
            return .answered(.cancelled(response), message: isWithdrawn ? conversation : nil)
        case nil:
            preconditionFailure("An item without a request has a target")
        }
    }
}
