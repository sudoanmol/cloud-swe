import Foundation
import Testing

@testable import CloudSWE

/// Loading the outbox from disk drops what can never be sent and leaves items still being saved alone.
@Suite("Outbox storage: loading from disk")
struct OutboxStorageLoadTests {
    private func makeTempDir() throws -> URL {
        let dir = FileManager.default.temporaryDirectory
            .appending(component: "cloudswe-load-\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func folder(_ name: String, in dir: URL, record: String?) throws -> URL {
        let folder = dir.appending(component: name, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        if let record { try Data(record.utf8).write(to: folder.appending(component: "item.json")) }
        return folder
    }

    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path(percentEncoded: false)) }

    @Test("Removes a record that no longer reads, so it isn't skipped on every launch")
    func removesAnUnreadableRecord() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let unreadable = try folder("old-record", in: dir, record: #"{"kind":"something-old"}"#)

        #expect(OutboxStorage(directory: dir).loadAll().isEmpty)
        #expect(!exists(unreadable))
    }

    @Test("Leaves an item that is still being saved, though its record hasn't landed yet")
    func leavesAnItemBeingSaved() throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let saving = OperationID.random()
        let inFlight = try folder(saving.rawValue, in: dir, record: nil)
        let crashed = try folder(OperationID.random().rawValue, in: dir, record: nil)

        #expect(OutboxStorage(directory: dir).loadAll(saving: [saving]).isEmpty)
        #expect(exists(inFlight))
        #expect(!exists(crashed))
    }

    @Test("Drops a record whose image file vanished on disk")
    func removesARecordMissingAnImageFile() async throws {
        let dir = try makeTempDir()
        defer { try? FileManager.default.removeItem(at: dir) }
        let storage = OutboxStorage(directory: dir)
        let opID = OperationID.random()
        let session = SessionID.random()
        let conversation = ConversationID("1")
        let image = OutboxImage(
            id: AttachmentID.random(),
            model: .init(data: Data([1, 2, 3]), mediaType: .png),
            original: .init(data: Data([4, 5, 6]), mediaType: .jpeg)
        )
        let body = try JSONEncoder.cloudSWE.encode(
            SubmitMessageRequest(operationId: opID, mode: .reject, text: "pic", attachments: [image.id]))
        let stored = OutboxStorage.storedImages(from: [image])
        let record = OutboxRecord(
            sequence: 1, operationId: opID, createdAt: .now,
            payload: .submitMessage(
                conversation: ConversationRef(session: session, conversation: conversation),
                requestBody: body, images: stored))
        try await storage.save(record, images: [image])

        // Delete the original image file to simulate partial corruption/eviction.
        let folder = storage.itemDirectory(for: opID)
        let originalFilename = try #require(stored.first?.original?.filename)
        try FileManager.default.removeItem(at: folder.appending(component: originalFilename))

        #expect(storage.loadAll().isEmpty)
        #expect(!exists(folder))
    }

    @Test("safeFilename neutralizes empty strings, dots and path separators")
    func safeFilenameNeutralizesTraversal() {
        #expect(OutboxStorage.safeFilename("") == "_empty")
        for unsafe in [".", "..", "../escape", "a/b\\c"] {
            let safe = OutboxStorage.safeFilename(unsafe)
            #expect(!safe.isEmpty)
            #expect(safe != "." && safe != "..")
            #expect(!safe.contains("/") && !safe.contains("\\"))
        }
        let uuid = "2d3e4f5a-6b7c-4d8e-9f0a-1b2c3d4e5f6a"
        #expect(OutboxStorage.safeFilename(uuid) == uuid)
    }
}
