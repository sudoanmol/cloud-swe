import Foundation

/// One changed file, as `GET …/changes` sends it (`protocol/src/changes.ts`, `FileChange`). Plain values, so the
/// viewer doesn't depend on the API models.
nonisolated struct CodeDiffFile: Hashable, Sendable {
    var path: String
    /// Where a renamed or copied file came from.
    var oldPath: String?
    /// `added`, `modified`, `deleted`, `renamed`, … kept as the server's word.
    var status: String
    /// Nil for a binary file.
    var added: Int?
    var removed: Int?
    var binary: Bool
    /// The file's unified diff as Git writes it. Nil when the server left it out, such as past its size limit.
    var patch: String?
    /// The patch stops early: the server cut it at its size limit.
    var patchTruncated: Bool
}

/// The JSON the page reads (`ios/web/src/payload.ts`). Every optional is written as `null`, never left out, because
/// the page tells a missing value from an empty one with `=== null`.
nonisolated enum CodeViewerPayload {
    struct Strings: Sendable, Equatable {
        var notShown: String
        var cutShort: String
        var binary: String

        static var standard: Strings {
            Strings(
                notShown: String(localized: "Too large to show"),
                cutShort: String(localized: "Cut short"),
                binary: String(localized: "Binary file")
            )
        }
    }

    struct Appearance: Encodable, Equatable, Sendable {
        var scheme: String
        var fontScale: Double
        var wrap: Bool
    }

    static func diff(_ files: [CodeDiffFile], footer: String?, strings: Strings) throws -> String {
        try json(DiffBody(files: files.map(DiffFileBody.init), footer: footer, strings: strings))
    }

    static func file(path: String, text: String, highlight: ClosedRange<Int>?) throws -> String {
        try json(FileBody(path: path, text: text, highlight: highlight))
    }

    static func collapsed(_ paths: Set<String>) throws -> String {
        try json(paths.sorted())
    }

    static func appearance(_ appearance: Appearance) throws -> String {
        try json(appearance)
    }

    private static func json(_ value: some Encodable) throws -> String {
        // Sorted, so the same content always encodes to the same string and a fold isn't taken for new content.
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        return String(decoding: try encoder.encode(value), as: UTF8.self)
    }

    private struct DiffFileBody: Encodable {
        let file: CodeDiffFile

        enum Keys: String, CodingKey {
            case path, oldPath, status, added, removed, binary, patch, patchTruncated, language
        }

        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: Keys.self)
            try c.encode(file.path, forKey: .path)
            try c.encode(file.oldPath, forKey: .oldPath)
            try c.encode(file.status, forKey: .status)
            try c.encode(file.added, forKey: .added)
            try c.encode(file.removed, forKey: .removed)
            try c.encode(file.binary, forKey: .binary)
            try c.encode(file.patch, forKey: .patch)
            try c.encode(file.patchTruncated, forKey: .patchTruncated)
            try c.encode(CodeLanguage.forPath(file.path)?.id, forKey: .language)
        }
    }

    private struct DiffBody: Encodable {
        let files: [DiffFileBody]
        let footer: String?
        let strings: Strings

        enum Keys: String, CodingKey {
            case files, footer, notShown, cutShort, binary
        }

        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: Keys.self)
            try c.encode(files, forKey: .files)
            try c.encode(footer, forKey: .footer)
            try c.encode(strings.notShown, forKey: .notShown)
            try c.encode(strings.cutShort, forKey: .cutShort)
            try c.encode(strings.binary, forKey: .binary)
        }
    }

    private struct FileBody: Encodable {
        let path: String
        let text: String
        let highlight: ClosedRange<Int>?

        enum Keys: String, CodingKey {
            case path, text, language, highlight
        }

        enum RangeKeys: String, CodingKey {
            case start, end
        }

        func encode(to encoder: any Encoder) throws {
            var c = encoder.container(keyedBy: Keys.self)
            try c.encode(path, forKey: .path)
            try c.encode(text, forKey: .text)
            try c.encode(CodeLanguage.forPath(path)?.id, forKey: .language)
            if let highlight {
                var range = c.nestedContainer(keyedBy: RangeKeys.self, forKey: .highlight)
                try range.encode(highlight.lowerBound, forKey: .start)
                try range.encode(highlight.upperBound, forKey: .end)
            } else {
                try c.encodeNil(forKey: .highlight)
            }
        }
    }
}

/// What the page tells the app, from the `codeViewer` message handler (`ios/web/src/bridge.ts`).
nonisolated enum CodeViewerEvent: Equatable, Sendable {
    /// The page's script is running and takes commands.
    case loaded
    /// The content sent last is on screen.
    case rendered
    /// The person tapped a file's header.
    case toggle(path: String)
    case error(String)

    init?(message body: Any) {
        guard let body = body as? [String: Any], let type = body["type"] as? String else { return nil }
        switch type {
        case "loaded": self = .loaded
        case "rendered": self = .rendered
        case "toggle":
            guard let path = body["path"] as? String else { return nil }
            self = .toggle(path: path)
        case "error": self = .error(body["message"] as? String ?? "")
        default: return nil
        }
    }
}
