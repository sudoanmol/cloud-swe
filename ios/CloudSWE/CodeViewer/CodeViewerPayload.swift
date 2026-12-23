import Foundation

/// One changed file, with what the page draws of it. A value the server left out is left out here too.
nonisolated struct CodeDiffFile: Hashable, Sendable, Encodable {
    let path: String
    /// Nil for a binary file.
    let added: Int?
    let removed: Int?
    var binary = false
    /// The file's unified diff as Git writes it. Nil when the server left it out, such as past its size limit.
    let patch: String?
    /// The server cut the patch at its size limit.
    var patchTruncated = false
}

/// The JSON the page reads (`ios/web/src/payload.ts`). It can be megabytes, so it is encoded once per answer, off the
/// main actor.
nonisolated enum CodeViewerPayload {
    @concurrent static func diff(_ files: [CodeDiffFile], footer: String? = nil) async throws -> String {
        try json(DiffBody(files: files, footer: footer))
    }

    @concurrent static func file(
        path: String, text: String, highlight: ClosedRange<Int>? = nil
    ) async throws -> String {
        try json(FileBody(path: path, text: text, highlight: highlight))
    }

    /// Called for each payload encoded, so a test can check that an action encodes only what it must.
    @TaskLocal static var onEncode: @Sendable () -> Void = {}

    private static func json(_ value: some Encodable) throws -> String {
        onEncode()
        // Sorted, so the same content always encodes to the same string.
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }

    private struct DiffBody: Encodable {
        let files: [CodeDiffFile]
        let footer: String?
    }

    private struct FileBody: Encodable {
        let path: String
        let text: String
        let highlight: ClosedRange<Int>?
    }
}

/// What the page tells the app, from the `codeViewer` message handler (`ios/web/src/bridge.ts`).
nonisolated enum CodeViewerEvent: Equatable, Sendable {
    /// The page's script is running and takes commands.
    case loaded
    /// The content shown under this number is on screen (`CodeViewerSender.shown`).
    case rendered(seq: Int)
    /// The person tapped a file's header.
    case toggle(path: String)
    /// A point on the way to the first draw, `at` milliseconds after the page began loading.
    case mark(String, at: Int)
    case error(String)

    init?(message body: Any) {
        guard let body = body as? [String: Any], let type = body["type"] as? String else { return nil }
        switch type {
        case "loaded": self = .loaded
        case "rendered":
            guard let seq = body["seq"] as? Int else { return nil }
            self = .rendered(seq: seq)
        case "mark":
            guard let name = body["name"] as? String else { return nil }
            self = .mark(name, at: body["at"] as? Int ?? 0)
        case "toggle":
            guard let path = body["path"] as? String else { return nil }
            self = .toggle(path: path)
        case "error": self = .error(body["message"] as? String ?? "")
        default: return nil
        }
    }
}
