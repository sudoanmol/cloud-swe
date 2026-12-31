import Foundation

/// How one tool call reads in the transcript: an icon, a verb and what it acted on ("Read `git/proxy.ts`",
/// "Edited `proxy.ts` +38 −6", "Ran `pnpm test`"). Tools the screen shows another way (the to-do list, questions)
/// have no summary.
nonisolated struct ToolSummary: Hashable, Sendable {
    /// What a group of calls counts it as.
    let kind: ToolGroupSummary.Kind
    /// The SF Symbol.
    let icon: String
    let verb: String
    /// The verb until the call is done: "Running" for "Ran", or "Waiting to run" while the sandbox is starting.
    private(set) var activeVerb: String
    /// The path, command, pattern, address or search query the call acted on.
    let target: String?
    /// The target is code (a path, command, pattern or address), drawn in the code font. A web search's query is
    /// words, drawn in the text font.
    let isTargetCode: Bool
    private(set) var added: Int?
    private(set) var removed: Int?
    private(set) var failed = false

    /// - Parameter sandboxIsStarting: a call that works in the sandbox can't have begun yet, so it says it waits.
    init?(_ tool: ToolActivity, sandboxIsStarting: Bool = false) {
        let path = tool.argument("path")
        switch tool.name {
        case "ask_user_question":
            return nil
        case "read":
            self.init(.read, "doc", "Read", "Reading", path)
        case "edit":
            self.init(.edit, "pencil.line", "Edited", "Editing", path)
            (added, removed) = tool.patchCounts
        case "write":
            self.init(.edit, "pencil.line", "Wrote", "Writing", path)
        case "bash":
            if let number = tool.openedPullRequest {
                self.init(
                    .command, "arrow.triangle.branch", "Opened pull request", "Opening pull request", "#\(number)",
                    isTargetCode: false)
            } else if tool.isInBackground {
                self.init(.command, "apple.terminal", "Started", "Starting", tool.command)
            } else {
                self.init(.command, "apple.terminal", "Ran", "Running", tool.command)
            }
        case "bash_output":
            self.init(.command, "apple.terminal", "Checked a background command", "Checking a background command")
        case "bash_stop":
            self.init(.command, "apple.terminal", "Stopped a background command", "Stopping a background command")
        case "grep":
            self.init(.codeSearch, "magnifyingglass", "Searched for", "Searching for", tool.argument("pattern"))
        case "find":
            self.init(.fileSearch, "magnifyingglass", "Looked for", "Looking for", tool.argument("pattern"))
        case "ls":
            self.init(.list, "folder", "Listed", "Listing", path ?? ".")
        case "web_search":
            self.init(
                .webSearch, "globe", "Searched the web for", "Searching the web for", tool.argument("query"),
                isTargetCode: false)
        case "web_fetch":
            self.init(.webRead, "globe", "Read", "Reading", tool.firstURL)
        case "skill":
            self.init(.other, "book", "Used the skill", "Loading the skill", tool.argument("name"))
        case "tool_search":
            self.init(
                .other, "powerplug", "Searched the tools for", "Searching the tools for", tool.argument("query"),
                isTargetCode: false)
        // One of an MCP server's tools. The server shows a call of the agent's own as that tool.
        case "tool_call":
            let called = [tool.argument("server"), tool.argument("tool")].compactMap(\.self).joined(separator: " ")
            self.init(
                .other, "powerplug", "Used", "Using", called.isEmpty ? "a tool" : called,
                isTargetCode: !called.isEmpty)
        case "delegate_task":
            self.init(
                .other, "person.2", "Started subagent", "Waiting for subagent", tool.argument("title"),
                isTargetCode: false)
        case "task_status":
            self.init(.other, "person.2", "Checked on the subagents", "Checking on the subagents")
        case "task_cancel":
            self.init(.other, "person.2", "Stopped a subagent", "Stopping a subagent")
        case "model_list":
            self.init(.other, "person.2", "Listed the models", "Listing the models")
        case "thread_list":
            self.init(.other, "bubble.left.and.bubble.right", "Listed the chats", "Listing the chats")
        case "thread_read":
            self.init(.other, "bubble.left.and.bubble.right", "Read a chat", "Reading a chat")
        case "thread_send":
            self.init(.other, "bubble.left.and.bubble.right", "Wrote to a chat", "Writing to a chat")
        case "git":
            self.init(.other, "arrow.triangle.branch", "Used Git", "Using Git")
        case "environment", "set_environment_variable", "request_network_secret":
            self.init(.other, "key", "Updated the environment", "Updating the environment")
        default:
            self.init(.other, "wrench.and.screwdriver", "Used \(tool.name)", "Using \(tool.name)")
        }
        if case .failed = tool.outcome { failed = true }
        if sandboxIsStarting, case .running(output: nil) = tool.outcome, let work = Self.sandboxWork(of: tool) {
            activeVerb = "Waiting to \(work)"
        }
    }

    /// What a tool does in the sandbox. Nil for one that runs without it, such as a web search.
    private static func sandboxWork(of tool: ToolActivity) -> String? {
        switch tool.name {
        case "bash": tool.isInBackground ? "start" : "run"
        case "read": "read"
        case "edit": "edit"
        case "write": "write"
        case "grep": "search for"
        case "find": "look for"
        case "ls": "list"
        case "git_clone": "use git_clone"
        default: nil
        }
    }

    private init(
        _ kind: ToolGroupSummary.Kind, _ icon: String, _ verb: String, _ activeVerb: String, _ target: String? = nil,
        isTargetCode: Bool = true
    ) {
        self.kind = kind
        self.icon = icon
        self.verb = verb
        self.activeVerb = activeVerb
        self.target = target
        self.isTargetCode = isTargetCode
    }

    /// "Read git/proxy.ts".
    var text: String {
        [verb, target].compactMap(\.self).joined(separator: " ")
    }

    /// The line for a call under way: "Running pnpm test", "Reading git/proxy.ts".
    var activeText: String {
        [activeVerb, target].compactMap(\.self).joined(separator: " ")
    }
}

nonisolated fileprivate extension ToolActivity {
    /// The first page a `web_fetch` asks for: its `urls` argument is a list.
    var firstURL: String? {
        guard case .array(let urls) = arguments?["urls"], case .string(let url)? = urls.first, !url.isEmpty else {
            return nil
        }
        return urls.count > 1 ? "\(url) +\(urls.count - 1) more" : url
    }

    /// A shell command's first line.
    var command: String? {
        argument("command").map { String($0.prefix { !$0.isNewline }) }
    }

    /// Whether a command was started to go on by itself.
    var isInBackground: Bool { arguments?["background"] == .bool(true) }

    /// Lines added and removed in an edit, from the unified patch the `edit` tool puts in its details.
    var patchCounts: (added: Int?, removed: Int?) {
        guard case .object(let fields) = details, case .string(let patch) = fields["patch"] else { return (nil, nil) }
        let lines = patch.split(separator: "\n").filter { !$0.hasPrefix("+++") && !$0.hasPrefix("---") }
        return (lines.count { $0.hasPrefix("+") }, lines.count { $0.hasPrefix("-") })
    }
}

/// The sentence a group of tool calls reads as, ported from T3 Code's `summarizeToolGroup`: the two kinds of call that
/// matter most are named in the order they first happened, and the rest are counted ("Read 3 files and ran 2
/// commands", "Searched code 2 times, changed 1 file, and performed 3 other actions").
nonisolated enum ToolGroupSummary {
    enum Kind: Hashable, Sendable {
        case read, edit, command, codeSearch, fileSearch, list, webSearch, webRead, other

        /// Lower comes first: what changed the workspace, then what read it, then the rest.
        var priority: Int {
            switch self {
            case .command, .edit: 0
            case .other: 2
            default: 1
            }
        }

        func label(_ count: Int) -> String {
            let s = count == 1 ? "" : "s"
            return switch self {
            case .read: "Read \(count) file\(s)"
            case .edit: "Changed \(count) file\(s)"
            case .command: "Ran \(count) command\(s)"
            case .codeSearch: "Searched code \(count) time\(s)"
            case .fileSearch: "Searched files"
            case .list: "Listed \(count) folder\(s)"
            case .webSearch: "Searched the web \(count) time\(s)"
            case .webRead: "Read \(count) web page\(s)"
            case .other: "Used \(count) tool\(s)"
            }
        }
    }

    /// The sentence for these calls, oldest first.
    static func sentence(_ calls: [ToolSummary]) -> String {
        let byKind = Dictionary(grouping: calls, by: \.kind)
        var kinds: [Kind] = []
        for call in calls where !kinds.contains(call.kind) { kinds.append(call.kind) }
        let top = kinds.sorted { $0.priority < $1.priority }.prefix(2)
        let named = kinds.filter(top.contains)

        var labels = named.map { kind in kind.label(count(byKind[kind] ?? [], of: kind)) }
        let rest = calls.count { !named.contains($0.kind) }
        if rest > 0 { labels.append("Performed \(rest) other action\(rest == 1 ? "" : "s")") }
        let clauses = labels.prefix(1) + labels.dropFirst().map { $0.prefix(1).lowercased() + $0.dropFirst() }
        return clauses.formatted(.list(type: .and).locale(Locale(identifier: "en_US")))
    }

    /// Files read or changed count once each, however many calls touched them; any other kind counts its calls.
    private static func count(_ calls: [ToolSummary], of kind: Kind) -> Int {
        guard kind == .read || kind == .edit else { return calls.count }
        let paths = calls.compactMap(\.target)
        return Set(paths).count + calls.count - paths.count
    }
}
