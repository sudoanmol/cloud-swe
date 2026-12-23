import Foundation
import Testing

@testable import CloudSWE

/// Loading the outbox from disk drops what can never be sent.
@Suite("Outbox storage: loading from disk")
struct OutboxStorageLoadTests {
    private let folder = TemporaryFolder()

    private func item(_ name: String, record: String?) throws -> URL {
        let item = folder.url.appending(component: name, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: item, withIntermediateDirectories: true)
        if let record { try Data(record.utf8).write(to: item.appending(component: "item.json")) }
        return item
    }

    private func exists(_ url: URL) -> Bool { FileManager.default.fileExists(atPath: url.path(percentEncoded: false)) }

    @Test("Removes a record that no longer reads, so it isn't skipped on every launch")
    func removesAnUnreadableRecord() throws {
        let unreadable = try item("old-record", record: #"{"kind":"something-old"}"#)

        #expect(folder.storage.loadAll().isEmpty)
        #expect(!exists(unreadable))
    }

    @Test("Removes a folder a crash left without its record")
    func removesAFolderWithoutItsRecord() throws {
        let crashed = try item(OperationID.random().rawValue, record: nil)

        #expect(folder.storage.loadAll().isEmpty)
        #expect(!exists(crashed))
    }

    @Test("Drops a record whose image file vanished on disk")
    func removesARecordMissingAnImageFile() throws {
        let storage = folder.storage
        let image = OutboxImage(
            id: .random(), model: .init(data: Data([1, 2, 3]), mediaType: .png),
            original: .init(data: Data([4, 5, 6]), mediaType: .jpeg))
        let message = SubmitMessageRequest.new(attachments: [image.id])
        let item = OutboxItem(id: message.operationId, message: message, images: [image], target: .testChat)
        try storage.save(item, images: [image])
        #expect(storage.loadAll() == [item])

        // Delete the original image file to simulate partial corruption/eviction.
        try FileManager.default.removeItem(at: storage.fileURL(of: item.uploads[1], in: item.id))

        #expect(storage.loadAll().isEmpty)
        #expect(!folder.holds(item.id))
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
