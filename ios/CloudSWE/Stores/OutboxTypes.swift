import Foundation

/// One image file held by the outbox until its upload is confirmed: raw bytes and their `ImageMediaType`.
nonisolated struct OutboxImageFile: Hashable, Sendable {
    let data: Data
    let mediaType: ImageMediaType
}

/// One image attached to a pending message: the model copy the agent reads, plus an optional full-size original.
nonisolated struct OutboxImage: Hashable, Sendable, Identifiable {
    let id: AttachmentID
    let model: OutboxImageFile
    let original: OutboxImageFile?

    init(id: AttachmentID, model: OutboxImageFile, original: OutboxImageFile? = nil) {
        self.id = id
        self.model = model
        self.original = original
    }
}

/// One mutation waiting in the outbox for a real server answer.
nonisolated struct OutboxItem: Hashable, Sendable, Identifiable {
    /// The mutation this item carries, with enough detail for screens to render it while sending.
    enum Kind: Hashable, Sendable {
        case createSession(CreateSessionRequest)
        /// A new chat: its session, then its first message. `created` is where the message goes, once known.
        case startChat(
            request: CreateSessionRequest, message: SubmitMessageRequest, imageIDs: [AttachmentID],
            created: ConversationRef?)
        case submitMessage(conversation: ConversationRef, request: SubmitMessageRequest, imageIDs: [AttachmentID])
        case cancelRun(conversation: ConversationRef, request: CancelRunRequest)
        /// An edit: the rewind before the edited message, then the new text. `rewound` is the new conversation the
        /// message goes to, once the rewind is answered.
        case rewind(
            conversation: ConversationRef, request: RewindRequest, message: SubmitMessageRequest,
            imageIDs: [AttachmentID], rewound: ConversationRef?)
        /// A queued message steered now: the cancel that withdraws it (`queued`), then its text sent again as a
        /// steer under its own operation ID. `withdrawn` once the cancel gave it back and the steer goes next.
        case steerNow(
            conversation: ConversationRef, cancel: CancelRunRequest, queued: OperationID, message: SubmitMessageRequest,
            withdrawn: Bool)
    }

    enum Status: Hashable, Sendable {
        /// Queued in its session or actively in flight.
        case sending
        /// Waiting to try again after no answer or an unconfirmed 503.
        case retrying(attempt: Int)
        /// Paused after a 401 sign-out; kept on disk until `Outbox.resume()` runs.
        case paused
    }

    let id: OperationID
    let createdAt: Date
    let kind: Kind
    var status: Status

    /// The session this item belongs to, or `nil` for session creation.
    var sessionID: SessionID? {
        conversation?.session
    }

    /// The conversation this item targets now, or `nil` before its session exists. An edit targets its new
    /// conversation once rewound.
    var conversation: ConversationRef? {
        switch kind {
        case .createSession: nil
        case .startChat(_, _, _, let created): created
        case .submitMessage(let conversation, _, _): conversation
        case .cancelRun(let conversation, _): conversation
        case .rewind(let conversation, _, _, _, let rewound): rewound ?? conversation
        case .steerNow(let conversation, _, _, _, _): conversation
        }
    }

    /// The message this item sends, if it sends one: on its own, or after its first request.
    var message: SubmitMessageRequest? {
        switch kind {
        case .createSession, .cancelRun: nil
        case .startChat(_, let message, _, _), .submitMessage(_, let message, _), .rewind(_, _, let message, _, _),
            .steerNow(_, _, _, let message, _):
            message
        }
    }
}

/// The server's answer when an outbox item succeeds.
nonisolated enum OutboxAnswer: Hashable, Sendable {
    case createdSession(CreateSessionResponse)
    case submittedMessage(OperationReceipt)
    case cancelledRun(CancelRunResponse)
    case rewound(RewindReceipt)
}

/// The final outcome of an outbox item once the server answered.
nonisolated enum OutboxOutcome: Hashable, Sendable {
    case succeeded(OutboxAnswer)
    case failed(ServiceError)
}

/// A finished outbox item recorded on `Outbox.recentEvents`, so state still updates when the original caller is gone.
nonisolated struct OutboxEvent: Hashable, Sendable, Identifiable {
    let id: OperationID
    let sessionID: SessionID?
    let outcome: OutboxOutcome
}

/// A message the server refused for good when no caller was waiting to hear it, such as one sent again after a
/// relaunch. It goes back to its chat's composer, as a refusal heard by its caller does.
nonisolated struct OutboxReturned: Sendable {
    /// The chat the message was for.
    let session: SessionID
    let message: SubmitMessageRequest
    /// The images it carried; empty when their files couldn't be read back.
    let images: [OutboxImage]
    let error: ServiceError
}

/// Retry schedule for attempts that got no answer or an unconfirmed 503: 1, 2, 4, 8, then every 15 seconds.
nonisolated enum OutboxBackoff {
    static let delays: [Duration] = [
        .seconds(1),
        .seconds(2),
        .seconds(4),
        .seconds(8),
        .seconds(15),
    ]

    /// Delay after the 1-based failed attempt (`1` -> 1 s, `2` -> 2 s, `3` -> 4 s, `4` -> 8 s, `5+` -> 15 s).
    static func delay(afterAttempt attempt: Int) -> Duration {
        let index = max(0, min(attempt - 1, delays.count - 1))
        return delays[index]
    }
}

/// How an outbox attempt failure is handled.
nonisolated enum OutboxFailureDisposition: Equatable, Sendable {
    /// Outcome is unknown; keep the item and retry with the same operation ID and body.
    case retry
    /// Token is missing or rejected; pause every lane and keep all items on disk.
    case signedOut
    /// Definitive answer from the server; remove the item and surface the error.
    case final(ServiceError)
}

nonisolated enum OutboxRetryPolicy {
    /// Server 503 codes where the server could not confirm whether the mutation took effect.
    static let retryableCodes: Set<ApiErrorCode> = [
        .messageUnconfirmed,
        .cancelUnconfirmed,
        .sandboxCreationUnconfirmed,
    ]

    static func classify(_ error: ServiceError) -> OutboxFailureDisposition {
        switch error {
        case .noAnswer:
            .retry
        case .signedOut:
            .signedOut
        case .api(let code, _, _):
            if let known = code.known, retryableCodes.contains(known) {
                .retry
            } else {
                .final(error)
            }
        case .badAnswer(let status):
            // A gateway 502/503/504 without an ApiError body leaves the origin outcome unknown.
            if status == 502 || status == 503 || status == 504 {
                .retry
            } else {
                .final(error)
            }
        }
    }
}

/// One atomic network step for an outbox item: either one unconfirmed image upload or the mutation itself.
nonisolated struct OutboxStep: Sendable {
    enum Action: Sendable {
        case uploadImage(index: Int, session: SessionID, id: AttachmentID, filename: String, mediaType: ImageMediaType, original: Bool)
        /// A started chat's creation, before its first message.
        case createChat(CreateSessionRequest)
        /// An edit's rewind, before its message.
        case rewind(ConversationRef, RewindRequest)
        /// The cancel that withdraws a queued message, before its steer.
        case withdraw(ConversationRef, CancelRunRequest, queued: OperationID)
        case mutate(OutboxItem.Kind)
    }

    enum Progress: Sendable {
        case uploadedImage(index: Int, original: Bool)
        /// The record's own request was answered (a chat created, a rewind done, a queued message withdrawn); its
        /// follow-up message is next, to the conversation given.
        case answered(OutboxAnswer, followUpTo: ConversationRef)
        case finished(OutboxAnswer)
    }

    let operationId: OperationID
    let action: Action
    let skippedAnyUpload: Bool

    static func next(for record: OutboxRecord) throws -> OutboxStep {
        let itemKind = try record.decodedItemKind()
        // A new chat is created first: its images need the session.
        if case .startChat(let request, _, _, nil) = itemKind {
            return OutboxStep(operationId: record.operationId, action: .createChat(request), skippedAnyUpload: false)
        }
        // An edit's rewind goes first: its message goes to the conversation the rewind makes.
        if case .rewind(let conversation, let request, _, _, nil) = itemKind {
            return OutboxStep(
                operationId: record.operationId, action: .rewind(conversation, request), skippedAnyUpload: false)
        }
        // A steer-now's cancel goes first: its steer goes only if the cancel withdrew the queued message.
        if case .steerNow(let conversation, let cancel, let queued, _, false) = itemKind {
            return OutboxStep(
                operationId: record.operationId, action: .withdraw(conversation, cancel, queued: queued),
                skippedAnyUpload: false)
        }
        if let session = record.imageSession {
            for (index, image) in record.images.enumerated() {
                if !image.uploadedModel {
                    return OutboxStep(
                        operationId: record.operationId,
                        action: .uploadImage(
                            index: index, session: session, id: image.id,
                            filename: image.modelFilename, mediaType: image.modelMediaType, original: false
                        ),
                        skippedAnyUpload: false
                    )
                }
                if let originalFilename = image.originalFilename,
                   let originalMediaType = image.originalMediaType,
                   !image.uploadedOriginal
                {
                    return OutboxStep(
                        operationId: record.operationId,
                        action: .uploadImage(
                            index: index, session: session, id: image.id,
                            filename: originalFilename, mediaType: originalMediaType, original: true
                        ),
                        skippedAnyUpload: false
                    )
                }
            }
        }

        let skippedAnyUpload = record.images.contains {
            $0.uploadedModel || ($0.originalFilename != nil && $0.uploadedOriginal)
        }
        return OutboxStep(operationId: record.operationId, action: .mutate(itemKind), skippedAnyUpload: skippedAnyUpload)
    }

    func run(service: any CloudService, storage: OutboxStorage) async throws -> Progress {
        switch action {
        case .uploadImage(let index, let session, let id, let filename, let mediaType, let original):
            let data = try await storage.readImageData(operationId: operationId, filename: filename)
            _ = try await service.uploadAttachment(id, in: session, data: data, mediaType: mediaType, original: original)
            return .uploadedImage(index: index, original: original)

        case .createChat(let request):
            let response = try await service.createSession(request)
            let created = ConversationRef(session: response.session.id, conversation: response.session.activeConversationId)
            return .answered(.createdSession(response), followUpTo: created)

        case .rewind(let conversation, let request):
            let receipt = try await service.rewind(request, in: conversation)
            let rewound = ConversationRef(session: conversation.session, conversation: receipt.conversationId)
            return .answered(.rewound(receipt), followUpTo: rewound)

        case .withdraw(let conversation, let cancel, let queued):
            let response = try await service.cancelRun(cancel, in: conversation)
            // Its turn started first: nothing was withdrawn, so the steer is dropped and the item ends here.
            guard response.restoredMessages.contains(where: { $0.operationId == queued }) else {
                return .finished(.cancelledRun(response))
            }
            return .answered(.cancelledRun(response), followUpTo: conversation)

        case .mutate(.createSession(let request)):
            return .finished(.createdSession(try await service.createSession(request)))

        case .mutate(.startChat(_, let message, _, let created)):
            guard let created else { preconditionFailure("A chat's first message is sent only after its creation") }
            return .finished(.submittedMessage(try await service.submitMessage(message, to: created)))

        case .mutate(.submitMessage(let conversation, let request, _)):
            return .finished(.submittedMessage(try await service.submitMessage(request, to: conversation)))

        case .mutate(.cancelRun(let conversation, let request)):
            return .finished(.cancelledRun(try await service.cancelRun(request, in: conversation)))

        case .mutate(.rewind(_, _, let message, _, let rewound)):
            guard let rewound else { preconditionFailure("An edited message is sent only after its rewind") }
            return .finished(.submittedMessage(try await service.submitMessage(message, to: rewound)))

        case .mutate(.steerNow(let conversation, _, _, let message, let withdrawn)):
            guard withdrawn else { preconditionFailure("A steer is sent only after its queued message is withdrawn") }
            return .finished(.submittedMessage(try await service.submitMessage(message, to: conversation)))
        }
    }
}
