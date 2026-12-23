import Foundation
import os

/// The outbox on disk: a folder per item, holding `item.json` and its message's image files. They can be read once
/// the phone was unlocked after a restart, so an item goes on behind the lock screen.
nonisolated struct OutboxStorage: Sendable {
    let directory: URL

    private static let logger = Logger(subsystem: "com.anmolhurkat.CloudSWE", category: "OutboxStorage")
    private static let writing: Data.WritingOptions = [.atomic, .completeFileProtectionUntilFirstUserAuthentication]

    func itemDirectory(for id: OperationID) -> URL {
        directory.appending(component: Self.safeFilename(id.rawValue), directoryHint: .isDirectory)
    }

    func fileURL(of upload: OutboxItem.Upload, in id: OperationID) -> URL {
        let name = Self.safeFilename(upload.image.rawValue) + (upload.original ? ".original" : ".model")
        return itemDirectory(for: id).appending(component: name)
    }

    /// Writes `item.json` last, so a crash midway leaves nothing that loads.
    func save(_ item: OutboxItem, images: [OutboxImage]) throws {
        let folder = itemDirectory(for: item.id)
        let files = images.flatMap { image in [image.model, image.original].compactMap(\.self) }
        do {
            try FileManager.default.createDirectory(
                at: folder, withIntermediateDirectories: true,
                attributes: [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication])
            for (upload, file) in zip(item.uploads, files) {
                try file.data.write(to: fileURL(of: upload, in: item.id), options: Self.writing)
            }
            try write(item)
        } catch {
            remove(item.id)
            throw error
        }
    }

    /// Replaces a saved item's record. One whose folder is gone stays gone: the write needs the folder.
    func update(_ item: OutboxItem) {
        do {
            try write(item)
        } catch {
            Self.logger.error("Couldn't update an outbox item: \(error.localizedDescription, privacy: .public)")
        }
    }

    func remove(_ id: OperationID) {
        try? FileManager.default.removeItem(at: itemDirectory(for: id))
    }

    func removeAll() {
        try? FileManager.default.removeItem(at: directory)
    }

    @concurrent
    func file(of upload: OutboxItem.Upload, in id: OperationID) async throws -> OutboxImageFile {
        OutboxImageFile(data: try Data(contentsOf: fileURL(of: upload, in: id)), mediaType: upload.mediaType)
    }

    /// The images as they were enqueued. Empty if a file can't be read.
    func images(of item: OutboxItem) async -> [OutboxImage] {
        var images: [OutboxImage] = []
        for upload in item.uploads {
            guard let file = try? await file(of: upload, in: item.id) else { return [] }
            if upload.original {
                images[images.count - 1].original = file
            } else {
                images.append(OutboxImage(id: upload.image, model: file))
            }
        }
        return images
    }

    /// The saved items, oldest first. What can never be sent is removed: a folder a crash left without its record, a
    /// record that no longer reads, or one missing an image.
    func loadAll() -> [OutboxItem] {
        let folders = (try? FileManager.default.contentsOfDirectory(at: directory, includingPropertiesForKeys: nil)) ?? []
        let items = folders.compactMap { folder -> OutboxItem? in
            if let item = load(folder) { return item }
            Self.logger.error("Dropped an outbox item that can't be sent")
            try? FileManager.default.removeItem(at: folder)
            return nil
        }
        return items.sorted { $0.sequence < $1.sequence }
    }

    private func load(_ folder: URL) -> OutboxItem? {
        guard let data = try? Data(contentsOf: folder.appending(component: "item.json")),
            let item = try? JSONDecoder.cloudSWE.decode(OutboxItem.self, from: data)
        else { return nil }
        let isWhole = item.uploads.allSatisfy { upload in
            FileManager.default.fileExists(atPath: fileURL(of: upload, in: item.id).path(percentEncoded: false))
        }
        return isWhole ? item : nil
    }

    private func write(_ item: OutboxItem) throws {
        let record = itemDirectory(for: item.id).appending(component: "item.json")
        try JSONEncoder.cloudSWE.encode(item).write(to: record, options: Self.writing)
    }

    /// Any string as one path component. A UUID stays as it is.
    static func safeFilename(_ raw: String) -> String {
        let safe = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-"))
        return raw.isEmpty ? "_empty" : raw.addingPercentEncoding(withAllowedCharacters: safe) ?? "_unreadable"
    }
}
