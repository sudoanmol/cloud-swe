import Foundation

/// What a step's arguments, details and output hold: Pi's `read`/`edit`/`grep`/`find`/`ls`, the web tools' structured
/// output (`server/src/tools/web/web-tools.ts`), and the Git and environment tools' arguments.
nonisolated enum ToolReading {
    /// The lines a ranged read returned. Pi's `read` takes a 1-based `offset` and a line `limit`.
    static func lines(_ tool: ToolActivity, text: String?) -> ClosedRange<Int>? {
        let offset = tool.arguments?["offset"]?.whole
        let limit = tool.arguments?["limit"]?.whole
        guard offset != nil || limit != nil else { return nil }
        let start = max(1, offset ?? 1)
        let returned = text.map { $0.split(separator: "\n", omittingEmptySubsequences: false).count }
        guard let count = returned ?? limit, count > 0 else { return nil }
        return start...(start + count - 1)
    }

    // MARK: Diffs

    /// A diff from the edit's own `edits` (`oldText`, `newText`), when the entry has no patch, such as an edit that
    /// failed or is still running. Each edit is one hunk; its line numbers count within the edits, not the file. The
    /// file headers are Pi's (`--- path`), since `a/` and `b/` prefixes read as a rename to the diff viewer.
    static func builtPatch(path: String, tool: ToolActivity) -> String? {
        var patch = ""
        var oldStart = 1
        var newStart = 1
        for edit in tool.arguments?["edits"]?.items ?? [] {
            guard case .string(let oldText) = edit["oldText"], case .string(let newText) = edit["newText"]
            else { continue }
            let (old, new) = (textLines(oldText), textLines(newText))
            patch += "@@ -\(oldStart),\(old.count) +\(newStart),\(new.count) @@\n"
            // The lines both sides share at the start and the end are context; the rest is removed and added.
            let head = zip(old, new).prefix { $0 == $1 }.count
            let tail = zip(old.dropFirst(head).reversed(), new.dropFirst(head).reversed()).prefix { $0 == $1 }.count
            let body =
                old.prefix(head).map { " \($0)" }
                + old.dropFirst(head).dropLast(tail).map { "-\($0)" }
                + new.dropFirst(head).dropLast(tail).map { "+\($0)" }
                + old.suffix(tail).map { " \($0)" }
            patch += body.joined(separator: "\n") + "\n"
            oldStart += old.count
            newStart += new.count
        }
        return patch.isEmpty ? nil : "--- \(path)\n+++ \(path)\n\(patch)"
    }

    private static func textLines(_ text: String) -> [Substring] {
        let lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        return lines.count > 1 && lines.last?.isEmpty == true ? lines.dropLast() : lines
    }

    static func counts(_ patch: String) -> (added: Int, removed: Int) {
        let lines = patch.split(separator: "\n").filter { !$0.hasPrefix("+++") && !$0.hasPrefix("---") }
        return (lines.count { $0.hasPrefix("+") }, lines.count { $0.hasPrefix("-") })
    }

    // MARK: Search

    /// One match per output line. `grep` writes `path:line: text`, `find` a path, `ls` a name under its folder,
    /// with a trailing `/` for a folder.
    static func matches(_ tool: ToolActivity, output: String?, paths: WorkspacePaths) -> [ToolDetail.Match] {
        let lines = (output ?? "").split(separator: "\n").map(String.init).filter { !$0.isBlank }
        return lines.map { line in
            if tool.name == "grep" {
                let parts = line.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
                guard parts.count > 1 else { return .init(text: line, path: nil) }
                return .init(text: line, path: paths.resolve(String(parts[0])), line: Int(parts[1]))
            }
            if line.hasSuffix("/") { return .init(text: line, path: nil) }
            let folder = tool.name == "ls" ? tool.argument("path").map { "\($0)/" } ?? "" : ""
            return .init(text: line, path: paths.resolve(folder + line))
        }
    }

    // MARK: Web

    /// `web_search`'s structured output: `{ results: [{ title?, url, snippet?, date? }] }`.
    static func links(_ structured: JSONValue?) -> [ToolDetail.Link] {
        (structured?["results"]?.items ?? []).compactMap { result in
            guard let url = result["url"].flatMap(webAddress) else { return nil }
            return .init(title: result["title"]?.text ?? url.absoluteString, url: url, snippet: result["snippet"]?.text)
        }
    }

    /// Only a web page's address becomes a link.
    static func webAddress(_ value: JSONValue) -> URL? {
        value.text.flatMap(URL.init).flatMap { ["https", "http"].contains($0.scheme) ? $0 : nil }
    }

    // MARK: Git and environment

    static func gitFields(_ tool: ToolActivity) -> [ToolDetail.Field] {
        if tool.name == "git" {
            return (tool.arguments ?? [:]).sorted { $0.key < $1.key }.compactMap { key, value in
                value.readable.map { .init(label: key, value: $0) }
            }
        }
        return [("branch", "Branch"), ("path", "Folder")].compactMap { key, label in
            tool.argument(key).map { .init(label: label, value: $0) }
        }
    }

    /// Names, hosts and the header a secret rides in. Never `value`, whatever the arguments hold.
    static func environmentFields(_ tool: ToolActivity) -> [ToolDetail.Field] {
        var fields: [ToolDetail.Field] = []
        if tool.name == "set_environment_variable" {
            let removes = (tool.arguments?["value"] ?? .null) == .null
            fields.append(.init(label: "Change", value: removes ? "Removed" : "Set"))
        }
        let hosts = (tool.arguments?["hosts"]?.items ?? []).compactMap(\.text)
        if !hosts.isEmpty { fields.append(.init(label: "Hosts", value: hosts.joined(separator: ", "))) }
        if let header = tool.argument("header") { fields.append(.init(label: "Header", value: header)) }
        // `request_network_secret` says why it needs the key: words for the person, not the value.
        if tool.name == "request_network_secret", let reason = tool.argument("reason") {
            fields.append(.init(label: "Reason", value: reason))
        }
        return fields
    }
}

nonisolated extension ToolActivity {
    /// An argument as a non-empty string.
    func argument(_ key: String) -> String? {
        if case .string(let value) = arguments?[key], !value.isEmpty { value } else { nil }
    }

    /// The output an outcome carries, whichever case it is.
    var outputText: String? {
        switch outcome {
        case .succeeded(let output), .running(let output): output
        case .failed(let failure): failure.output
        case .interrupted(let interrupted): interrupted.output
        case .uncertain(let uncertain): uncertain.output
        case .unavailable, .pending, .unknown: nil
        }
    }

    /// The number of the GitHub pull request a finished `gh pr create` printed the address of. Other commands that print
    /// one (`gh pr view`) only read it.
    var openedPullRequest: String? {
        guard name == "bash", argument("command")?.contains("pr create") == true,
            case .succeeded(let output?) = outcome
        else { return nil }
        for token in output.split(whereSeparator: { $0.isWhitespace || ",)\"'".contains($0) }) {
            guard token.hasPrefix("https://github.com/"), let marker = token.range(of: "/pull/") else { continue }
            let number = token[marker.upperBound...].prefix { $0.isNumber }
            if !number.isEmpty { return String(number) }
        }
        return nil
    }
}

nonisolated extension JSONValue {
    subscript(key: String) -> JSONValue? {
        if case .object(let fields) = self { fields[key] } else { nil }
    }

    var items: [JSONValue] {
        if case .array(let items) = self { items } else { [] }
    }

    /// A string that isn't empty.
    var text: String? {
        if case .string(let text) = self, !text.isEmpty { text } else { nil }
    }

    var whole: Int? {
        if case .number(let number) = self { Int(number) } else { nil }
    }

    /// Indented JSON with its keys sorted; a string on its own as itself.
    var readable: String? {
        if case .string(let text) = self { return text }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        return (try? encoder.encode(self)).map { String(decoding: $0, as: UTF8.self) }
    }
}

nonisolated extension String {
    /// Empty, or only spaces and newlines.
    var isBlank: Bool { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}
