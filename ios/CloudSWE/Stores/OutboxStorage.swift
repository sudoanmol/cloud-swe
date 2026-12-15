import Foundation
import os

/// Persisted form of one pending outbox item.
///
/// The exact JSON request body is encoded once on enqueue and saved verbatim inside `item.json` so retries and
/// post-restart replays send the exact same request. Image files sit alongside `item.json` inside the item's folder
/// and are written before `item.json`, so an interrupted write leaves no `item.json` to load.
nonisolated struct OutboxRecord: Hashable, Sendable, Codable {
    enum Kind: Hashable, Sendable, Codable {
        case createSession
        case submitMessage(session: SessionID, conversation: ConversationID)
        case cancelRun(session: SessionID, conversation: ConversationID)
        case rewind(session: SessionID, conversation: ConversationID)
    }

    struct StoredImage: Hashable, Sendable, Codable {
        let id: AttachmentID
        let modelMediaType: ImageMediaType
        let modelFilename: String
        var uploadedModel: Bool
        let originalMediaType: ImageMediaType?
        let originalFilename: String?
        var uploadedOriginal: Bool
    }

    /// A message that goes once the record's own request is answered, kept in the same record so the two are one
    /// intent: a new chat's first message after its creation, an edited message after the rewind before it, or a
    /// queued message steered now after the cancel that withdraws it. After a restart the outbox finishes the first
    /// request and then sends the message, so a kill in between never leaves an empty chat, a cut conversation or a
    /// withdrawn message without its new message. Its images are the record's `images`, uploaded once the message's
    /// conversation is known.
    struct FollowUp: Hashable, Sendable, Codable {
        let operationId: OperationID
        /// The message's UTF-8 JSON, encoded once like `requestBody`.
        let requestBody: Data
        /// On a cancel: the queued message it withdraws. The follow-up goes only if the cancel gave that one back;
        /// if its turn started first, the follow-up is dropped and the message runs as it was.
        var withdrawing: OperationID?
        /// Where the message goes, set from the first request's answer: the new chat, the rewind's new conversation,
        /// or the cancel's own.
        var session: SessionID?
        var conversation: ConversationID?

        var target: ConversationRef? {
            guard let session, let conversation else { return nil }
            return ConversationRef(session: session, conversation: conversation)
        }
    }

    let sequence: UInt64
    let operationId: OperationID
    let createdAt: Date
    let kind: Kind
    /// UTF-8 JSON bytes produced once by `JSONEncoder.cloudSWE`.
    let requestBody: Data
    var images: [StoredImage]
    /// On a `createSession` that starts a chat, on every `rewind` (the edited message), and on a `cancelRun` that
    /// steers a queued message now (the steer).
    var followUp: FollowUp?

    /// The session the images go to: the message's, or a follow-up's once its conversation is known.
    var imageSession: SessionID? {
        switch kind {
        case .submitMessage(let session, _): session
        case .createSession, .rewind: followUp?.session
        case .cancelRun: nil
        }
    }

    var conversation: ConversationRef? {
        switch kind {
        case .createSession:
            followUp?.target
        case .submitMessage(let session, let conversation),
             .cancelRun(let session, let conversation),
             .rewind(let session, let conversation):
            ConversationRef(session: session, conversation: conversation)
        }
    }

    /// Reconstructs the exact Swift request value from the saved JSON bytes.
    func decodedItemKind() throws -> OutboxItem.Kind {
        let decoder = JSONDecoder.cloudSWE
        switch kind {
        case .createSession:
            let decoded = try decoder.decode(DecodedCreateSessionRequest.self, from: requestBody)
            guard let followUp else { return .createSession(decoded.request) }
            let message = try decoder.decode(DecodedSubmitMessageRequest.self, from: followUp.requestBody)
            return .startChat(
                request: decoded.request, message: message.request, imageIDs: images.map(\.id),
                created: followUp.target)
        case .submitMessage(let session, let conversation):
            let decoded = try decoder.decode(DecodedSubmitMessageRequest.self, from: requestBody)
            return .submitMessage(
                conversation: ConversationRef(session: session, conversation: conversation),
                request: decoded.request,
                imageIDs: images.map(\.id)
            )
        case .cancelRun(let session, let conversation):
            let decoded = try decoder.decode(DecodedCancelRunRequest.self, from: requestBody)
            let chat = ConversationRef(session: session, conversation: conversation)
            guard let followUp else { return .cancelRun(conversation: chat, request: decoded.request) }
            guard let queued = followUp.withdrawing else {
                throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "A steer without its message"))
            }
            let message = try decoder.decode(DecodedSubmitMessageRequest.self, from: followUp.requestBody)
            return .steerNow(
                conversation: chat, cancel: decoded.request, queued: queued, message: message.request,
                withdrawn: followUp.target != nil)
        case .rewind(let session, let conversation):
            let decoded = try decoder.decode(DecodedRewindRequest.self, from: requestBody)
            guard let followUp else {
                throw DecodingError.dataCorrupted(.init(codingPath: [], debugDescription: "A rewind without its message"))
            }
            let message = try decoder.decode(DecodedSubmitMessageRequest.self, from: followUp.requestBody)
            return .rewind(
                conversation: ConversationRef(session: session, conversation: conversation),
                request: decoded.request, message: message.request, imageIDs: images.map(\.id),
                rewound: followUp.target)
        }
    }
}

/// Disk store for `Outbox`: one folder per pending operation under `directory`, protected with
/// `FileProtectionType.completeUntilFirstUserAuthentication`.
nonisolated struct OutboxStorage: Sendable {
    let directory: URL

    private static let logger = Logger(subsystem: "com.anmolhurkat.CloudSWE", category: "OutboxStorage")
    private static let recordFilename = "item.json"
    private static let writeOptions: Data.WritingOptions = [
        .atomic,
        .completeFileProtectionUntilFirstUserAuthentication,
    ]
    private static var directoryAttributes: [FileAttributeKey: Any] {
        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication]
    }

    init(directory: URL) {
        self.directory = directory
    }

    func itemDirectory(for operationId: OperationID) -> URL {
        directory.appending(component: Self.safeFilename(operationId.rawValue), directoryHint: .isDirectory)
    }

    func recordURL(for operationId: OperationID) -> URL {
        itemDirectory(for: operationId).appending(component: Self.recordFilename, directoryHint: .notDirectory)
    }

    func fileURL(for operationId: OperationID, filename: String) -> URL {
        itemDirectory(for: operationId).appending(component: filename, directoryHint: .notDirectory)
    }

    /// Writes any image files first and `item.json` last, so a crash mid-write never leaves a half-written record. Runs
    /// off the main actor: a message's images can be tens of megabytes.
    @concurrent
    func save(_ record: OutboxRecord, images: [OutboxImage]) async throws {
        let fm = FileManager.default
        try fm.createDirectory(at: directory, withIntermediateDirectories: true, attributes: Self.directoryAttributes)

        let folder = itemDirectory(for: record.operationId)
        try fm.createDirectory(at: folder, withIntermediateDirectories: true, attributes: Self.directoryAttributes)

        do {
            for (stored, image) in zip(record.images, images) {
                let modelURL = folder.appending(component: stored.modelFilename, directoryHint: .notDirectory)
                try image.model.data.write(to: modelURL, options: Self.writeOptions)
                if let original = image.original, let originalFilename = stored.originalFilename {
                    let originalURL = folder.appending(component: originalFilename, directoryHint: .notDirectory)
                    try original.data.write(to: originalURL, options: Self.writeOptions)
                }
            }

            let data = try JSONEncoder.cloudSWE.encode(record)
            try data.write(to: recordURL(for: record.operationId), options: Self.writeOptions)
        } catch {
            try? fm.removeItem(at: folder)
            throw error
        }
    }

    /// Atomically updates an already-saved `item.json` (for example, marking an attachment upload confirmed). A record
    /// whose folder is gone stays gone: the atomic write needs the folder.
    func update(_ record: OutboxRecord) {
        do {
            let data = try JSONEncoder.cloudSWE.encode(record)
            try data.write(to: recordURL(for: record.operationId), options: Self.writeOptions)
        } catch {
            Self.logger.error("Failed to update outbox item \(record.operationId.rawValue, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Removes the operation's folder, including `item.json` and any saved image files.
    func remove(operationId: OperationID) {
        let folder = itemDirectory(for: operationId)
        do {
            if FileManager.default.fileExists(atPath: folder.path(percentEncoded: false)) {
                try FileManager.default.removeItem(at: folder)
            }
        } catch {
            Self.logger.error("Failed to remove outbox item \(operationId.rawValue, privacy: .public): \(error.localizedDescription, privacy: .public)")
        }
    }

    /// Reads one saved image file, off the main actor.
    @concurrent
    func readImageData(operationId: OperationID, filename: String) async throws -> Data {
        try Data(contentsOf: fileURL(for: operationId, filename: filename))
    }

    /// The record's saved images, as they were enqueued. Nil if a file can't be read.
    @concurrent
    func readImages(of record: OutboxRecord) async -> [OutboxImage]? {
        do {
            return try record.images.map { stored in
                let model = try Data(contentsOf: fileURL(for: record.operationId, filename: stored.modelFilename))
                var original: OutboxImageFile?
                if let filename = stored.originalFilename, let type = stored.originalMediaType {
                    original = OutboxImageFile(
                        data: try Data(contentsOf: fileURL(for: record.operationId, filename: filename)), mediaType: type)
                }
                return OutboxImage(
                    id: stored.id, model: OutboxImageFile(data: model, mediaType: stored.modelMediaType),
                    original: original)
            }
        } catch {
            Self.logger.error("Failed to read outbox images of \(record.operationId.rawValue, privacy: .public)")
            return nil
        }
    }

    /// Loads every valid pending record in creation (`sequence`) order. It removes what can never be sent: a folder a
    /// crash left without its record, a record that no longer reads, or one missing an image. Items still being saved
    /// (`saving`) are left alone, since their folder may not have its record yet.
    func loadAll(saving: Set<OperationID> = []) -> [OutboxRecord] {
        let fm = FileManager.default
        guard fm.fileExists(atPath: directory.path(percentEncoded: false)) else { return [] }

        let folders: [URL]
        do {
            folders = try fm.contentsOfDirectory(
                at: directory,
                includingPropertiesForKeys: [.isDirectoryKey],
                options: [.skipsHiddenFiles]
            )
        } catch {
            Self.logger.error("Failed to list outbox directory: \(error.localizedDescription, privacy: .public)")
            return []
        }

        let decoder = JSONDecoder.cloudSWE
        var loaded: [OutboxRecord] = []
        let inUse = Set(saving.map { Self.safeFilename($0.rawValue) })

        for folder in folders {
            let isDir = (try? folder.resourceValues(forKeys: [.isDirectoryKey]).isDirectory) ?? false
            guard isDir, !inUse.contains(folder.lastPathComponent) else { continue }

            let jsonURL = folder.appending(component: Self.recordFilename, directoryHint: .notDirectory)
            guard fm.fileExists(atPath: jsonURL.path(percentEncoded: false)) else {
                // Incomplete write before item.json landed: safe to discard.
                try? fm.removeItem(at: folder)
                continue
            }

            do {
                let data = try Data(contentsOf: jsonURL)
                let record = try decoder.decode(OutboxRecord.self, from: data)
                _ = try record.decodedItemKind()
                guard hasAllImageFiles(for: record, in: folder, fileManager: fm) else {
                    Self.logger.error("Outbox item \(record.operationId.rawValue, privacy: .public) is missing an image file")
                    try? fm.removeItem(at: folder)
                    continue
                }
                loaded.append(record)
            } catch {
                Self.logger.error("Failed to decode outbox item at \(folder.lastPathComponent, privacy: .public): \(error.localizedDescription, privacy: .public)")
                try? fm.removeItem(at: folder)
            }
        }

        loaded.sort { $0.sequence < $1.sequence }
        return loaded
    }

    static func storedImages(from images: [OutboxImage]) -> [OutboxRecord.StoredImage] {
        images.enumerated().map { index, image in
            let prefix = "\(index)-\(safeFilename(image.id.rawValue))"
            return OutboxRecord.StoredImage(
                id: image.id,
                modelMediaType: image.model.mediaType,
                modelFilename: "\(prefix)-model.bin",
                uploadedModel: false,
                originalMediaType: image.original?.mediaType,
                originalFilename: image.original == nil ? nil : "\(prefix)-original.bin",
                uploadedOriginal: image.original == nil
            )
        }
    }

    private func hasAllImageFiles(for record: OutboxRecord, in folder: URL, fileManager: FileManager) -> Bool {
        for image in record.images {
            let modelPath = folder.appending(component: image.modelFilename, directoryHint: .notDirectory).path(percentEncoded: false)
            if !fileManager.fileExists(atPath: modelPath) { return false }
            if let originalFilename = image.originalFilename {
                let originalPath = folder.appending(component: originalFilename, directoryHint: .notDirectory).path(percentEncoded: false)
                if !fileManager.fileExists(atPath: originalPath) { return false }
            }
        }
        return true
    }

    /// Maps any string to a single safe path component; UUIDs pass through unchanged.
    static func safeFilename(_ raw: String) -> String {
        guard !raw.isEmpty else { return "_empty" }
        guard raw != ".", raw != ".." else {
            return raw.utf8.map { String(format: "_%02x", $0) }.joined()
        }
        var result = ""
        result.reserveCapacity(raw.count)
        for byte in raw.utf8 {
            let isSafe =
                (byte >= 48 && byte <= 57) ||   // 0-9
                (byte >= 65 && byte <= 90) ||   // A-Z
                (byte >= 97 && byte <= 122) ||  // a-z
                byte == 45 ||                   // -
                byte == 46                      // .
            if isSafe {
                result.append(Character(UnicodeScalar(byte)))
            } else {
                result.append(String(format: "_%02x", byte))
            }
        }
        return result
    }
}

// MARK: - Lossless decoding of the four Encodable request bodies

private nonisolated struct DecodedInitialRepo: Decodable {
    let url: String
    let branch: String?

    var value: InitialRepo { InitialRepo(url: url, branch: branch) }
}

private nonisolated struct DecodedModelChoice: Decodable {
    let provider: ModelProvider
    let id: ModelID
    let effort: ThinkingEffort?

    var value: ModelChoice { ModelChoice(provider: provider, id: id, effort: effort) }
}

private nonisolated struct DecodedCreateSessionRequest: Decodable {
    let operationId: OperationID
    let template: String?
    let environment: String?
    let repo: DecodedInitialRepo?
    let model: DecodedModelChoice?

    var request: CreateSessionRequest {
        CreateSessionRequest(
            operationId: operationId,
            template: template,
            environment: environment,
            repo: repo?.value,
            model: model?.value
        )
    }
}

private nonisolated struct DecodedSubmitMessageRequest: Decodable {
    let operationId: OperationID
    let mode: MessageMode
    let text: String
    let attachments: [AttachmentID]?

    var request: SubmitMessageRequest {
        SubmitMessageRequest(operationId: operationId, mode: mode, text: text, attachments: attachments)
    }
}

private nonisolated struct DecodedCancelRunRequest: Decodable {
    let operationId: OperationID
    let runId: RunID

    var request: CancelRunRequest {
        CancelRunRequest(operationId: operationId, runId: runId)
    }
}

private nonisolated struct DecodedRewindRequest: Decodable {
    let operationId: OperationID
    let before: EntryID

    var request: RewindRequest {
        RewindRequest(operationId: operationId, before: before)
    }
}
