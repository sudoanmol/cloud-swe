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
}
