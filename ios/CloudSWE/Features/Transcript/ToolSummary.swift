import Foundation

/// How one tool call reads in the transcript: an icon, a verb and what it acted on ("Read `git/proxy.ts`",
/// "Edited `proxy.ts` +38 −6", "Ran `pnpm test`"). Tools the screen shows another way (the to-do list, questions)
/// have no summary.
nonisolated struct ToolSummary: Hashable, Sendable {
    enum Icon: Hashable, Sendable {
        case file, terminal, edit, search, folder, web, script, git, environment, other
    }

    let icon: Icon
    let verb: String
    /// The verb while the call runs: "Running" for "Ran", "Reading" for "Read".
    let activeVerb: String
    /// The path, command, pattern, address or search query the call acted on.
    let target: String?
    /// The target is code (a path, command, pattern or address), drawn in the code font. A web search's query is
    /// words, drawn in the text font.
    let isTargetCode: Bool
    let added: Int?
    let removed: Int?
    let failed: Bool
    /// A shell command, which opens its output when tapped.
    let isCommand: Bool

    init?(_ tool: ToolActivity) {
        let path = tool.argument("path")
        switch tool.name {
        case "todo", "ask_user_question":
            return nil
        case "read":
            self.init(.file, "Read", "Reading", path)
        case "edit":
            let counts = tool.patchCounts
            self.init(.edit, "Edited", "Editing", path, added: counts?.added, removed: counts?.removed)
        case "write":
            self.init(.edit, "Wrote", "Writing", path)
        case "bash":
            if let number = tool.openedPullRequest {
                self.init(.git, "Opened pull request", "Opening pull request", "#\(number)", isTargetCode: false)
            } else {
                self.init(.terminal, "Ran", "Running", tool.command, isCommand: true)
            }
        case "bash_background":
            self.init(.terminal, "Started", "Starting", tool.command)
        case "bash_output":
            self.init(.terminal, "Checked a background command", "Checking a background command", nil)
        case "bash_stop":
            self.init(.terminal, "Stopped a background command", "Stopping a background command", nil)
        case "grep":
            self.init(.search, "Searched for", "Searching for", tool.argument("pattern"))
        case "find":
            self.init(.search, "Looked for", "Looking for", tool.argument("pattern"))
        case "ls":
            self.init(.folder, "Listed", "Listing", path ?? ".")
        case "web_search":
            self.init(.web, "Searched the web for", "Searching the web for", tool.argument("query"), isTargetCode: false)
        case "web_fetch":
            self.init(.web, "Read", "Reading", tool.firstURL)
        case "codemode":
            self.init(.script, "Ran a script", "Running a script", nil)
        case "git":
            self.init(.git, "Used Git", "Using Git", nil)
        case "environment", "set_environment_variable", "request_network_secret":
            self.init(.environment, "Updated the environment", "Updating the environment", nil)
        default:
            self.init(.other, "Used \(tool.name)", "Using \(tool.name)", nil)
        }
        if case .failed = tool.outcome {
            self = ToolSummary(
                icon, verb, activeVerb, target, added: added, removed: removed, failed: true, isCommand: isCommand,
                isTargetCode: isTargetCode)
        }
    }

    private init(
        _ icon: Icon, _ verb: String, _ activeVerb: String, _ target: String?, added: Int? = nil, removed: Int? = nil, failed: Bool = false,
        isCommand: Bool = false, isTargetCode: Bool = true
    ) {
        self.icon = icon
        self.verb = verb
        self.activeVerb = activeVerb
        self.target = target
        self.added = added
        self.removed = removed
        self.failed = failed
        self.isCommand = isCommand
        self.isTargetCode = isTargetCode
    }

    /// The words for a call still running: the command itself, or the verb and target.
    var runningText: String {
        if isCommand, let target { return target }
        return [verb, target].compactMap(\.self).joined(separator: " ")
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

    /// Lines added and removed in an edit, from the unified patch Pi's `edit` tool puts in its details.
    var patchCounts: (added: Int, removed: Int)? {
        guard case .object(let fields) = details, case .string(let patch) = fields["patch"] else { return nil }
        var added = 0
        var removed = 0
        for line in patch.split(separator: "\n", omittingEmptySubsequences: false) {
            if line.hasPrefix("+++") || line.hasPrefix("---") { continue }
            if line.hasPrefix("+") { added += 1 } else if line.hasPrefix("-") { removed += 1 }
        }
        return (added, removed)
    }
}
