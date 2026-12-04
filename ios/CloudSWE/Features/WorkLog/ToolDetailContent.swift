import Foundation

/// What a step's detail view draws, by kind of tool. Each case keeps only fields the tool's entry carries: Pi's
/// `read`/`edit`/`write`/`bash` arguments and details, the web tools' structured output (`server/src/tools/web.ts`),
/// code mode's `code` and nested calls, and the Git and environment tools' arguments.
nonisolated enum ToolDetailContent: Hashable, Sendable {
    /// A shell command and what it wrote.
    case command(command: String, cwd: String?, output: String?)
    /// A file the agent read, as it got it back. `lines` is set when it read a range.
    case read(path: String, text: String?, lines: ClosedRange<Int>?, workspacePath: String?)
    /// One edit's unified diff: the patch Pi made, or one built from the edit's old and new text.
    case edit(path: String, patch: String?, added: Int, removed: Int, workspacePath: String?)
    /// A whole file the agent wrote.
    case write(path: String, text: String?, workspacePath: String?)
    /// `grep`, `find` or `ls`: what was looked for and each line that came back.
    case search(query: String, results: [SearchResult])
    case webSearch(query: String, results: [WebResult], output: String?)
    case webFetch(urls: [URL], output: String?)
    /// A code-mode script, the calls it made and what it returned.
    case script(code: String?, calls: [NestedCallSummary], result: String?)
    /// Labelled arguments and what came back: the Git tools.
    case fields(subject: String?, fields: [Field], output: String?)
    /// An environment tool: names only, never a value.
    case environment(name: String?, fields: [Field])
    /// A tool the app doesn't know: its arguments as JSON and its output.
    case other(arguments: String?, output: String?)

    struct Field: Hashable, Sendable {
        let label: String
        let value: String
    }

    struct SearchResult: Hashable, Sendable, Identifiable {
        let id: Int
        let text: String
        /// The file the line names, as the tool wrote it, when it names one.
        let path: String?
        let line: Int?
    }

    struct WebResult: Hashable, Sendable, Identifiable {
        var id: String { url.absoluteString }
        let title: String
        let url: URL
        let snippet: String?
    }

    init(_ tool: ToolActivity, kind: ToolDetail.Kind, session: Session?) {
        let output = tool.workLogOutput.flatMap { $0.isEmpty ? nil : $0 }
        let path = tool.workLogString("path")
        let workspace = path.flatMap { WorkLogPaths.workspace($0, in: session) }
        switch kind {
        case .command:
            let id = tool.workLogString("id").map { "\(tool.name) \($0)" }
            self = .command(
                command: tool.workLogString("command") ?? id ?? tool.name,
                cwd: tool.workLogString("cwd") ?? Self.workingDirectory(session), output: output)
        case .read:
            self = .read(
                path: path ?? "", text: output, lines: Self.readRange(tool, text: output), workspacePath: workspace)
        case .edit:
            let patch = Self.patch(tool) ?? Self.builtPatch(path: path ?? "file", tool: tool)
            let counts = patch.map(Self.counts) ?? (added: 0, removed: 0)
            self = .edit(
                path: path ?? "", patch: patch, added: counts.added, removed: counts.removed, workspacePath: workspace)
        case .write:
            self = .write(path: path ?? "", text: tool.workLogString("content"), workspacePath: workspace)
        case .search:
            self = .search(query: Self.searchQuery(tool), results: Self.searchResults(tool, output: output))
        case .webSearch:
            self = .webSearch(
                query: tool.workLogString("query") ?? "", results: Self.webResults(tool.structuredOutput),
                output: output)
        case .webFetch:
            self = .webFetch(urls: Self.urls(tool.arguments?["urls"]), output: output)
        case .script:
            self = .script(code: tool.workLogString("code"), calls: tool.nestedCalls, result: output)
        case .git:
            self = .fields(
                subject: tool.workLogString("url"), fields: Self.gitFields(tool), output: output)
        case .environment:
            self = .environment(name: tool.workLogString("name"), fields: Self.environmentFields(tool))
        case .other:
            self = .other(arguments: Self.json(tool.arguments), output: output)
        }
    }

    /// The title line: the command, path, pattern, query, address or name the step acted on.
    var headline: String? {
        switch self {
        case .command(let command, _, _): command
        case .read(let path, _, _, _), .edit(let path, _, _, _, _), .write(let path, _, _): path.isEmpty ? nil : path
        case .search(let query, _), .webSearch(let query, _, _): query.isEmpty ? nil : query
        case .webFetch(let urls, _): urls.first?.absoluteString
        case .script: nil
        case .fields(let subject, _, _): subject
        case .environment(let name, _): name
        case .other: nil
        }
    }

    /// The workspace path "Open in Files" opens, for a step on one file.
    var workspacePath: String? {
        switch self {
        case .read(_, _, _, let path), .edit(_, _, _, _, let path), .write(_, _, let path): path
        default: nil
        }
    }

    /// Nothing came back to show: the view draws its empty line, or the failure's own words.
    var isEmpty: Bool {
        switch self {
        case .command(_, _, let output), .other(_, let output): output?.isBlank ?? true
        case .read(_, let text, _, _), .write(_, let text, _): text == nil
        case .edit(_, let patch, _, _, _): patch == nil
        case .search(_, let results): results.isEmpty
        case .webSearch(_, let results, let output): results.isEmpty && (output?.isBlank ?? true)
        case .webFetch(_, let output): output?.isBlank ?? true
        case .script(let code, let calls, let result): code == nil && calls.isEmpty && (result?.isBlank ?? true)
        case .fields(_, let fields, let output): fields.isEmpty && (output?.isBlank ?? true)
        case .environment(let name, _): name == nil
        }
    }

    /// The view draws the tool's output text, so a failure's words are already on screen when there is any.
    var drawsOutput: Bool {
        switch self {
        case .edit, .write, .environment: false
        default: true
        }
    }

    var copyText: String {
        switch self {
        case .command(let command, _, let output): output.flatMap { $0.isEmpty ? nil : $0 } ?? command
        case .read(let path, let text, _, _), .write(let path, let text, _): text ?? path
        case .edit(let path, let patch, _, _, _): patch ?? path
        case .search(let query, let results): results.isEmpty ? query : results.map(\.text).joined(separator: "\n")
        case .webSearch(let query, let results, let output):
            results.isEmpty
                ? (output ?? query) : results.map { "\($0.title)\n\($0.url.absoluteString)" }.joined(separator: "\n\n")
        case .webFetch(let urls, let output): output ?? urls.map(\.absoluteString).joined(separator: "\n")
        case .script(let code, _, let result): code ?? result ?? ""
        case .fields(let subject, let fields, let output):
            output ?? subject ?? fields.map { "\($0.label): \($0.value)" }.joined(separator: "\n")
        case .environment(let name, let fields):
            ([name].compactMap(\.self) + fields.map { "\($0.label): \($0.value)" }).joined(separator: "\n")
        case .other(let arguments, let output): output ?? arguments ?? ""
        }
    }

    // MARK: Commands

    /// The sandbox root is the session's base repository: show the folder the person knows, not the sandbox path.
    private static func workingDirectory(_ session: Session?) -> String? {
        guard let repo = session?.repos.first(where: \.base) ?? session?.repos.first else { return nil }
        return "~/\(repo.path)"
    }

    // MARK: Files

    /// Pi's `read` takes a 1-based `offset` and a line `limit`. The range ends where the returned text does.
    private static func readRange(_ tool: ToolActivity, text: String?) -> ClosedRange<Int>? {
        let offset = tool.workLogNumber("offset")
        let limit = tool.workLogNumber("limit")
        guard offset != nil || limit != nil else { return nil }
        let start = max(1, offset ?? 1)
        let returned = text.map { $0.split(separator: "\n", omittingEmptySubsequences: false).count }
        guard let count = returned ?? limit, count > 0 else { return nil }
        return start...(start + count - 1)
    }

    /// The unified patch Pi's `edit` tool puts in its details.
    private static func patch(_ tool: ToolActivity) -> String? {
        guard case .object(let fields) = tool.details, case .string(let patch) = fields["patch"], !patch.isEmpty
        else { return nil }
        return patch
    }

    /// A diff from the edit's own `edits` (`oldText`, `newText`), when the entry has no patch, such as an edit that
    /// failed or is still running. Each edit is one hunk; its line numbers count within the edits, not the file. The
    /// file headers are Pi's (`--- path`), since `a/` and `b/` prefixes read as a rename to the diff viewer.
    static func builtPatch(path: String, tool: ToolActivity) -> String? {
        guard case .array(let edits) = tool.arguments?["edits"] else { return nil }
        var hunks: [String] = []
        var oldLine = 1
        var newLine = 1
        for edit in edits {
            guard case .object(let fields) = edit, case .string(let old) = fields["oldText"],
                case .string(let new) = fields["newText"]
            else { continue }
            let hunk = hunk(old: lines(old), new: lines(new), oldStart: oldLine, newStart: newLine)
            hunks.append(hunk.text)
            oldLine += hunk.oldCount
            newLine += hunk.newCount
        }
        guard !hunks.isEmpty else { return nil }
        return (["--- \(path)", "+++ \(path)"] + hunks).joined(separator: "\n") + "\n"
    }

    /// The lines both sides share at the start and the end are context; the rest is removed and added.
    private static func hunk(
        old: [Substring], new: [Substring], oldStart: Int, newStart: Int
    ) -> (text: String, oldCount: Int, newCount: Int) {
        var head = 0
        while head < old.count, head < new.count, old[head] == new[head] { head += 1 }
        var tail = 0
        while tail < old.count - head, tail < new.count - head, old[old.count - 1 - tail] == new[new.count - 1 - tail] {
            tail += 1
        }
        var body = old[..<head].map { " \($0)" }
        body += old[head..<(old.count - tail)].map { "-\($0)" }
        body += new[head..<(new.count - tail)].map { "+\($0)" }
        body += old[(old.count - tail)...].map { " \($0)" }
        let header = "@@ -\(oldStart),\(old.count) +\(newStart),\(new.count) @@"
        return (([header] + body).joined(separator: "\n"), old.count, new.count)
    }

    private static func lines(_ text: String) -> [Substring] {
        var lines = text.split(separator: "\n", omittingEmptySubsequences: false)
        if lines.count > 1, lines.last?.isEmpty == true { lines.removeLast() }
        return lines
    }

    private static func counts(_ patch: String) -> (added: Int, removed: Int) {
        var added = 0
        var removed = 0
        for line in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("+++") || line.hasPrefix("---") { continue }
            if line.hasPrefix("+") { added += 1 } else if line.hasPrefix("-") { removed += 1 }
        }
        return (added, removed)
    }

    // MARK: Search

    private static func searchQuery(_ tool: ToolActivity) -> String {
        if tool.name == "ls" { return tool.workLogString("path") ?? "." }
        return tool.workLogString("pattern") ?? tool.workLogString("query") ?? tool.name
    }

    /// One result per output line. `grep` writes `path:line: text`, `find` a path, `ls` a name under its folder,
    /// with a trailing `/` for a folder.
    private static func searchResults(_ tool: ToolActivity, output: String?) -> [SearchResult] {
        guard let output else { return [] }
        let folder = tool.workLogString("path")
        let lines = output.split(separator: "\n").map(String.init).filter { !$0.isBlank }
        return lines.enumerated().map { index, line in
            switch tool.name {
            case "grep":
                let parts = line.split(separator: ":", maxSplits: 2, omittingEmptySubsequences: false)
                let number = parts.count > 1 ? Int(parts[1]) : nil
                return SearchResult(
                    id: index, text: line, path: parts.count > 1 ? String(parts[0]) : nil, line: number)
            case "ls":
                let isFolder = line.hasSuffix("/")
                let path = isFolder ? nil : [folder, line].compactMap(\.self).filter { $0 != "." }
                    .joined(separator: "/")
                return SearchResult(id: index, text: line, path: path, line: nil)
            default:
                return SearchResult(id: index, text: line, path: line.hasSuffix("/") ? nil : line, line: nil)
            }
        }
    }

    // MARK: Web

    /// `web_search`'s structured output: `{ results: [{ title?, url, snippet?, date? }] }`.
    private static func webResults(_ structured: JSONValue?) -> [WebResult] {
        guard case .object(let fields) = structured, case .array(let results) = fields["results"] else { return [] }
        return results.compactMap { item in
            guard case .object(let result) = item, case .string(let address) = result["url"],
                let url = URL(string: address), url.scheme == "https" || url.scheme == "http"
            else { return nil }
            let title = if case .string(let title) = result["title"], !title.isEmpty { title } else { address }
            let snippet = if case .string(let snippet) = result["snippet"], !snippet.isEmpty { snippet } else { nil as String? }
            return WebResult(title: title, url: url, snippet: snippet)
        }
    }

    private static func urls(_ value: JSONValue?) -> [URL] {
        guard case .array(let items) = value else { return [] }
        return items.compactMap { item in
            guard case .string(let address) = item, let url = URL(string: address),
                url.scheme == "https" || url.scheme == "http"
            else { return nil }
            return url
        }
    }

    // MARK: Git and environment

    private static func gitFields(_ tool: ToolActivity) -> [Field] {
        let known: [(String, String)] = [("branch", "Branch"), ("path", "Folder")]
        if tool.name == "git_clone" || tool.name == "git_set_base_repo" {
            return known.compactMap { key, label in tool.workLogString(key).map { Field(label: label, value: $0) } }
        }
        return (tool.arguments ?? [:]).sorted { $0.key < $1.key }.compactMap { key, value in
            Self.json(value).map { Field(label: key, value: $0) }
        }
    }

    /// Names, hosts and the header a secret rides in. Never `value`, whatever the arguments hold.
    private static func environmentFields(_ tool: ToolActivity) -> [Field] {
        var fields: [Field] = []
        if tool.name == "set_environment_variable" {
            let removes: Bool
            switch tool.arguments?["value"] {
            case nil, .null?: removes = true
            default: removes = false
            }
            fields.append(Field(label: "Change", value: removes ? "Removed" : "Set"))
        }
        if case .array(let hosts) = tool.arguments?["hosts"] {
            let names = hosts.compactMap { if case .string(let host) = $0 { host } else { nil } }
            if !names.isEmpty { fields.append(Field(label: "Hosts", value: names.joined(separator: ", "))) }
        }
        if let header = tool.workLogString("header") { fields.append(Field(label: "Header", value: header)) }
        return fields
    }

    // MARK: JSON

    /// Arguments as readable JSON: indented, keys sorted, a string on its own as itself.
    static func json(_ value: [String: JSONValue]?) -> String? {
        guard let value, !value.isEmpty else { return nil }
        return json(.object(value))
    }

    static func json(_ value: JSONValue) -> String? {
        if case .string(let text) = value { return text }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        guard let data = try? encoder.encode(value) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }
}

nonisolated extension ToolActivity {
    /// An argument as a whole number.
    func workLogNumber(_ key: String) -> Int? {
        if case .number(let value) = arguments?[key] { Int(value) } else { nil }
    }
}

nonisolated extension String {
    /// Empty, or only spaces and newlines.
    var isBlank: Bool { trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
}
