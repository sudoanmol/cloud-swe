import Foundation
import os

/// Persisted form of one pending outbox item.
///
/// The exact JSON request body is encoded once on enqueue and saved verbatim inside `item.json` so retries and
/// post-restart replays send the exact same request. Image files sit alongside `item.json` inside the item's folder
/// and are written before `item.json`, so an interrupted write leaves no `item.json` to load.
nonisolated struct OutboxRecord: Hashable, Sendable, Codable {
    struct StoredFile: Hashable, Sendable, Codable {
        let mediaType: ImageMediaType
        let filename: String
        var uploaded: Bool
    }

    struct StoredImage: Hashable, Sendable, Codable {
        let id: AttachmentID
        var model: StoredFile
        var original: StoredFile?
    }

    struct StartChat: Hashable, Sendable, Codable {
        enum Phase: Hashable, Sendable, Codable {
            case creating
            case sendingMessage(to: ConversationRef)
        }

        let requestBody: Data
        let messageId: OperationID
        let messageBody: Data
        var images: [StoredImage]
        var phase: Phase = .creating

        var created: ConversationRef? {
            if case .sendingMessage(let target) = phase { target } else { nil }
        }
    }

    struct Rewind: Hashable, Sendable, Codable {
        enum Phase: Hashable, Sendable, Codable {
            case rewinding
            case sendingMessage(to: ConversationRef)
        }

        let conversation: ConversationRef
        let requestBody: Data
        let messageId: OperationID
        let messageBody: Data
        var images: [StoredImage]
        var phase: Phase = .rewinding

        var rewound: ConversationRef? {
            if case .sendingMessage(let target) = phase { target } else { nil }
        }
    }

    struct SteerNow: Hashable, Sendable, Codable {
        enum Phase: Hashable, Sendable, Codable {
            case withdrawing
            case sendingSteer
        }

        let conversation: ConversationRef
        let requestBody: Data
        let queued: OperationID
        let messageId: OperationID
        let messageBody: Data
        var phase: Phase = .withdrawing

        var isWithdrawn: Bool { phase == .sendingSteer }
    }

    enum Payload: Hashable, Sendable, Codable {
        case createSession(requestBody: Data)
        case submitMessage(conversation: ConversationRef, requestBody: Data, images: [StoredImage])
        case cancelRun(conversation: ConversationRef, requestBody: Data)
        case startChat(StartChat)
        case rewind(Rewind)
        case steerNow(SteerNow)

        /// Whether another enqueue with `other` represents the exact same initial intent (ignoring progress flags).
        func matchesIntent(of other: Payload) -> Bool {
            switch (self, other) {
            case (.createSession(let a), .createSession(let b)):
                a == b
            case (.submitMessage(let ca, let ra, let ia), .submitMessage(let cb, let rb, let ib)):
                ca == cb && ra == rb && ia.map(\.id) == ib.map(\.id)
            case (.cancelRun(let ca, let ra), .cancelRun(let cb, let rb)):
                ca == cb && ra == rb
            case (.startChat(let a), .startChat(let b)):
                a.requestBody == b.requestBody && a.messageId == b.messageId && a.messageBody == b.messageBody
                    && a.images.map(\.id) == b.images.map(\.id)
            case (.rewind(let a), .rewind(let b)):
                a.conversation == b.conversation && a.requestBody == b.requestBody && a.messageId == b.messageId
                    && a.messageBody == b.messageBody && a.images.map(\.id) == b.images.map(\.id)
            case (.steerNow(let a), .steerNow(let b)):
                a.conversation == b.conversation && a.requestBody == b.requestBody && a.queued == b.queued
                    && a.messageId == b.messageId && a.messageBody == b.messageBody
            default:
                false
            }
        }
    }

    let sequence: UInt64
    let operationId: OperationID
    let createdAt: Date
    var payload: Payload

    var images: [StoredImage] {
        get {
            switch payload {
            case .submitMessage(_, _, let images): images
            case .startChat(let start): start.images
            case .rewind(let rewind): rewind.images
            case .createSession, .cancelRun, .steerNow: []
            }
        }
        set {
            switch payload {
            case .submitMessage(let conversation, let requestBody, _):
                payload = .submitMessage(conversation: conversation, requestBody: requestBody, images: newValue)
            case .startChat(var start):
                start.images = newValue
                payload = .startChat(start)
            case .rewind(var rewind):
                rewind.images = newValue
                payload = .rewind(rewind)
            case .createSession, .cancelRun, .steerNow:
                break
            }
        }
    }

    var followUpId: OperationID? {
        switch payload {
        case .startChat(let start): start.messageId
        case .rewind(let rewind): rewind.messageId
        case .steerNow(let steer): steer.messageId
        case .createSession, .submitMessage, .cancelRun: nil
        }
    }

    var isFollowUpPhase: Bool {
        switch payload {
        case .startChat(let start): start.created != nil
        case .rewind(let rewind): rewind.rewound != nil
        case .steerNow(let steer): steer.isWithdrawn
        case .createSession, .submitMessage, .cancelRun: false
        }
    }

    /// The session the images go to: the message's, or a follow-up's once its conversation is known.
    var imageSession: SessionID? {
        switch payload {
        case .submitMessage(let conversation, _, _): conversation.session
        case .startChat(let start): start.created?.session
        case .rewind(let rewind): rewind.rewound?.session
        case .createSession, .cancelRun, .steerNow: nil
        }
    }

    var conversation: ConversationRef? {
        switch payload {
        case .createSession: nil
        case .submitMessage(let conversation, _, _), .cancelRun(let conversation, _): conversation
        case .startChat(let start): start.created
        case .rewind(let rewind): rewind.conversation
        case .steerNow(let steer): steer.conversation
        }
    }

    /// Advances a two-phase record once its first request is answered. Returns false if the record has no follow-up.
    mutating func advanceFollowUp(to target: ConversationRef) -> Bool {
        switch payload {
        case .startChat(var start):
            start.phase = .sendingMessage(to: target)
            payload = .startChat(start)
            return true
        case .rewind(var rewind):
            rewind.phase = .sendingMessage(to: target)
            payload = .rewind(rewind)
            return true
        case .steerNow(var steer):
            steer.phase = .sendingSteer
            payload = .steerNow(steer)
            return true
        case .createSession, .submitMessage, .cancelRun:
            return false
        }
    }

    /// Reconstructs the exact Swift request value from the saved JSON bytes.
    func decodedItemKind() throws -> OutboxItem.Kind {
        let decoder = JSONDecoder.cloudSWE
        switch payload {
        case .createSession(let requestBody):
            return .createSession(try decoder.decode(CreateSessionRequest.self, from: requestBody))
        case .submitMessage(let conversation, let requestBody, let images):
            let decoded = try decoder.decode(SubmitMessageRequest.self, from: requestBody)
            return .submitMessage(conversation: conversation, request: decoded, imageIDs: images.map(\.id))
        case .cancelRun(let conversation, let requestBody):
            let decoded = try decoder.decode(CancelRunRequest.self, from: requestBody)
            return .cancelRun(conversation: conversation, request: decoded)
        case .startChat(let start):
            let request = try decoder.decode(CreateSessionRequest.self, from: start.requestBody)
            let message = try decoder.decode(SubmitMessageRequest.self, from: start.messageBody)
            return .startChat(
                request: request, message: message, imageIDs: start.images.map(\.id), created: start.created)
        case .rewind(let rewind):
            let request = try decoder.decode(RewindRequest.self, from: rewind.requestBody)
            let message = try decoder.decode(SubmitMessageRequest.self, from: rewind.messageBody)
            return .rewind(
                conversation: rewind.conversation, request: request, message: message,
                imageIDs: rewind.images.map(\.id), rewound: rewind.rewound)
        case .steerNow(let steer):
            let cancel = try decoder.decode(CancelRunRequest.self, from: steer.requestBody)
            let message = try decoder.decode(SubmitMessageRequest.self, from: steer.messageBody)
            return .steerNow(
                conversation: steer.conversation, cancel: cancel, queued: steer.queued, message: message,
                withdrawn: steer.isWithdrawn)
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
                let modelURL = folder.appending(component: stored.model.filename, directoryHint: .notDirectory)
                try image.model.data.write(to: modelURL, options: Self.writeOptions)
                if let original = image.original, let storedOriginal = stored.original {
                    let originalURL = folder.appending(component: storedOriginal.filename, directoryHint: .notDirectory)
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
                let model = try Data(contentsOf: fileURL(for: record.operationId, filename: stored.model.filename))
                let original = try stored.original.map { file in
                    OutboxImageFile(
                        data: try Data(contentsOf: fileURL(for: record.operationId, filename: file.filename)),
                        mediaType: file.mediaType)
                }
                return OutboxImage(
                    id: stored.id, model: OutboxImageFile(data: model, mediaType: stored.model.mediaType),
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
                model: OutboxRecord.StoredFile(
                    mediaType: image.model.mediaType, filename: "\(prefix)-model.bin", uploaded: false),
                original: image.original.map {
                    OutboxRecord.StoredFile(
                        mediaType: $0.mediaType, filename: "\(prefix)-original.bin", uploaded: false)
                }
            )
        }
    }

    private func hasAllImageFiles(for record: OutboxRecord, in folder: URL, fileManager: FileManager) -> Bool {
        for image in record.images {
            let modelPath = folder.appending(component: image.model.filename, directoryHint: .notDirectory).path(percentEncoded: false)
            if !fileManager.fileExists(atPath: modelPath) { return false }
            if let original = image.original {
                let originalPath = folder.appending(component: original.filename, directoryHint: .notDirectory).path(percentEncoded: false)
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
