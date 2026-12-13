import Foundation

/// The sentence a group of tool calls reads as, ported from T3 Code's `summarizeToolGroup`: calls are sorted into
/// kinds, the two kinds that matter most are named in the order they first happened, and the rest are counted
/// ("Read 3 files and ran 2 commands", "Searched code 2 times, changed 1 file, and performed 3 other actions").
nonisolated enum ToolGroupSummary {
    /// What a call did, for the sentence.
    enum Kind: Hashable, Sendable {
        case read, edit, command, codeSearch, fileSearch, list, webSearch, webRead, script, other

        init(tool name: String) {
            switch name {
            case "read": self = .read
            case "edit", "write": self = .edit
            case "bash", "bash_background", "bash_output", "bash_stop": self = .command
            case "grep": self = .codeSearch
            case "find": self = .fileSearch
            case "ls": self = .list
            case "web_search": self = .webSearch
            case "web_fetch": self = .webRead
            case "codemode": self = .script
            default: self = .other
            }
        }

        /// Lower comes first: what changed the workspace, then what read it, then the rest.
        var priority: Int {
            switch self {
            case .command, .edit, .script: 0
            case .other: 2
            default: 1
            }
        }

        func label(_ count: Int) -> String {
            switch self {
            case .read: "Read \(count) \(count == 1 ? "file" : "files")"
            case .edit: "Changed \(count) \(count == 1 ? "file" : "files")"
            case .command: "Ran \(count) \(count == 1 ? "command" : "commands")"
            case .codeSearch: "Searched code \(times(count))"
            case .fileSearch: "Searched files"
            case .list: "Listed \(count) \(count == 1 ? "folder" : "folders")"
            case .webSearch: "Searched the web \(times(count))"
            case .webRead: "Read \(count) web \(count == 1 ? "page" : "pages")"
            case .script: "Ran \(count) \(count == 1 ? "script" : "scripts")"
            case .other: "Used \(count) \(count == 1 ? "tool" : "tools")"
            }
        }

        private func times(_ count: Int) -> String { count == 1 ? "1 time" : "\(count) times" }
    }

    /// The sentence for these calls, oldest first.
    static func sentence(_ tools: [ToolActivity]) -> String {
        var order: [Kind] = []
        var byKind: [Kind: [ToolActivity]] = [:]
        for tool in tools {
            let kind = Kind(tool: tool.name)
            if byKind[kind] == nil { order.append(kind) }
            byKind[kind, default: []].append(tool)
        }
        let named = order.enumerated()
            .sorted { ($0.element.priority, $0.offset) < ($1.element.priority, $1.offset) }
            .prefix(2)
            .sorted { $0.offset < $1.offset }
            .map(\.element)
        var labels = named.map { kind in kind.label(count(kind, byKind[kind] ?? [])) }
        let rest = tools.count - named.reduce(0) { $0 + (byKind[$1]?.count ?? 0) }
        if rest > 0 { labels.append("Performed \(rest) other \(rest == 1 ? "action" : "actions")") }
        let clauses = labels.enumerated().map { index, label in
            index == 0 ? label : label.prefix(1).lowercased() + label.dropFirst()
        }
        return join(clauses)
    }

    /// Files read or changed count once each, however many calls touched them; any other kind counts its calls.
    private static func count(_ kind: Kind, _ tools: [ToolActivity]) -> Int {
        guard kind == .read || kind == .edit else { return tools.count }
        let paths = tools.map { tool -> String? in
            if case .string(let path) = tool.arguments?["path"], !path.isEmpty { path } else { nil }
        }
        return Set(paths.compactMap(\.self)).count + paths.count { $0 == nil }
    }

    /// "A", "A and B", "A, B, and C".
    private static func join(_ clauses: [String]) -> String {
        switch clauses.count {
        case 0: ""
        case 1: clauses[0]
        case 2: "\(clauses[0]) and \(clauses[1])"
        default: clauses.dropLast().joined(separator: ", ") + ", and " + (clauses.last ?? "")
        }
    }
}
