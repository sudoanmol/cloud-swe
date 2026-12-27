import Foundation

/// One step's detail, read from its tool entry alone: what the agent asked for, what came back, how it ended and how
/// long it took. Nothing here reads the sandbox, so a step opens at once, even when the sandbox is asleep or gone.
nonisolated struct ToolDetail: Hashable, Sendable {
    /// The command, path, pattern, query, address or name the step acted on.
    struct Headline: Hashable, Sendable {
        enum Style: Hashable, Sendable {
            case code, shell, prose, link(URL)
        }

        let text: String
        var style = Style.code
    }

    struct Tag: Hashable, Sendable {
        let text: String
        var isCode = false
    }

    /// A step whose content is a file or a diff, drawn by the code viewer.
    enum Viewer: Hashable, Sendable {
        case file(path: String, text: String, label: String)
        case diff(CodeDiffFile)

        var label: String {
            switch self {
            case .file(_, _, let label): label
            case .diff: "Change"
            }
        }

        /// What the code viewer reads, encoded off the main actor. Nil when it did not encode.
        func payload() async -> String? {
            switch self {
            case .file(let path, let text, _): try? await CodeViewerPayload.file(path: path, text: text)
            case .diff(let file): try? await CodeViewerPayload.diff([file])
            }
        }
    }

    struct Section: Hashable, Sendable {
        enum Body: Hashable, Sendable {
            case code(String), prose(String), markdown(String), nothing(String)
            case matches([Match]), links([Link]), fields([Field]), calls([NestedCallSummary])
        }

        let label: String
        let body: Body

        init(_ label: String, _ body: Body) {
            self.label = label
            self.body = body
        }

        /// Code, or the words for none.
        init(_ label: String, code: String?, else nothing: String) {
            let code = code.flatMap { $0.isBlank ? nil : $0 }
            self.init(label, code.map(Body.code) ?? .nothing(nothing))
        }
    }

    /// One line `grep`, `find` or `ls` answered, and the file it names, by its workspace path.
    struct Match: Hashable, Sendable {
        let text: String
        let path: String?
        var line: Int?
    }

    struct Link: Hashable, Sendable {
        var title: String?
        let url: URL
        var snippet: String?
    }

    struct Field: Hashable, Sendable {
        let label: String
        let value: String
    }

    /// The sheet's title: what kind of step this was.
    private(set) var title: String
    private(set) var headline: Headline?
    private(set) var tag: Tag?
    private(set) var viewer: Viewer?
    private(set) var sections: [Section] = []
    /// What the copy button puts on the pasteboard: the step's main content.
    private(set) var copyText = ""
    /// The file "Open in Files" opens, by its workspace path, for a step on one file.
    private(set) var workspacePath: String?
    /// The line it scrolls to: where a ranged read began, or the first line an edit changed.
    private(set) var openLine: Int?
    /// A failed or unresolved call's own words, shown when the output on screen doesn't already say them.
    private(set) var note: String?
    let images: [ImageRef]
    let isRunning: Bool
    private let outcome: ToolOutcome
    private let exitCode: Int?
    /// When the call's message came, or when a live call was first seen.
    private let start: Date?
    /// When the result was committed; nil while the call runs, or when only the live layer holds it.
    private let endedAt: Date?

    /// Nil when the entry is gone, or is not a tool call. A live call's ID is `live-<tool call ID>`: it is read from
    /// the live layer, or from its committed entry once it has one. `live` is read only then, so a screen showing a
    /// committed step doesn't follow every streamed token.
    ///
    /// The detail doesn't depend on the time: a running step's seconds come from `seconds(at:)`.
    init?(entries: [Entry], live: @autoclosure () -> LiveState = .idle, id: EntryID, session: Session?) {
        guard let found = Self.find(id, entries: entries, live: live) else { return nil }
        let tool = found.tool
        title = tool.name
        images = tool.images
        outcome = tool.outcome
        exitCode = tool.structuredOutput?["exitCode"]?.whole
        isRunning =
            switch tool.outcome {
            case .running, .pending: true
            default: false
            }
        start = Self.callStart(of: tool, in: entries) ?? found.seenAt
        endedAt = found.endedAt
        describe(tool, paths: WorkspacePaths(session: session))
    }

    /// Seconds from the call's message to its result, or to `now` while it still runs.
    func seconds(at now: Date) -> Double? {
        guard let start, let end = isRunning ? now : endedAt else { return nil }
        let seconds = end.timeIntervalSince(start)
        return seconds >= 0 ? seconds : nil
    }

    /// The first pill: how the call ended, in the same words for every tool.
    var status: (word: String, symbol: String?, tone: DSMetadataPill.Tone) {
        let exit = exitCode.map { "Exit \($0)" }
        switch outcome {
        case .succeeded:
            return exitCode ?? 0 == 0 ? (exit ?? "Passed", "checkmark", .success) : (exit ?? "Passed", "xmark", .error)
        case .failed: return (exit ?? "Failed", "xmark", .error)
        case .running: return ("Running", nil, .neutral)
        case .interrupted: return ("Stopped", nil, .neutral)
        case .uncertain: return ("Outcome unknown", nil, .neutral)
        case .unavailable: return ("Unavailable", nil, .neutral)
        case .pending: return ("Waiting", nil, .neutral)
        case .unknown: return ("Unknown", nil, .neutral)
        }
    }

    // MARK: By tool

    private mutating func describe(_ tool: ToolActivity, paths: WorkspacePaths) {
        let output = tool.outputText.flatMap { $0.isEmpty ? nil : $0 }
        let path = tool.argument("path")
        note = Self.note(tool.outcome, output: output, isDrawn: true)

        switch tool.name {
        case "bash", "bash_background", "bash_output", "bash_stop":
            let command = tool.argument("command") ?? tool.argument("id").map { "\(tool.name) \($0)" } ?? tool.name
            title = "Command"
            headline = Headline(text: command, style: .shell)
            tag = tool.argument("cwd").map { Tag(text: $0, isCode: true) }
            sections = [Section("Output", code: output, else: "No output")]
            copyText = output ?? command

        case "read":
            title = "Read"
            setFile(path, paths: paths, text: output, label: "Contents")
            if output == nil, note == nil, images.isEmpty { sections = [Section("Contents", .nothing("No output"))] }
            if let lines = ToolReading.lines(tool, text: output) {
                tag = Tag(text: FileViewText.lines(lines))
                openLine = lines.lowerBound
            }

        case "write":
            let text = tool.argument("content")
            title = "Write"
            note = Self.note(tool.outcome, output: output, isDrawn: false)
            setFile(path, paths: paths, text: text, label: "Written")
            if text == nil, note == nil { sections = [Section("Written", .nothing("No content"))] }

        case "edit":
            title = "Edit"
            note = Self.note(tool.outcome, output: output, isDrawn: false)
            setFile(path, paths: paths, text: nil, label: "")
            openLine = tool.details?["firstChangedLine"]?.whole.flatMap { $0 >= 1 ? $0 : nil }
            if let patch = tool.details?["patch"]?.text ?? ToolReading.builtPatch(path: path ?? "file", tool: tool) {
                let (added, removed) = ToolReading.counts(patch)
                viewer = .diff(CodeDiffFile(path: path ?? "", added: added, removed: removed, patch: patch))
                copyText = patch
            }

        case "grep", "find", "ls":
            let folder = tool.name == "ls" ? path ?? "." : nil
            let query = folder ?? tool.argument("pattern") ?? tool.argument("query") ?? tool.name
            let matches = ToolReading.matches(tool, output: output, paths: paths)
            title = tool.name == "ls" ? "List" : "Search"
            headline = Headline(text: query)
            tag = Self.count(matches.count, "result")
            sections = [Section("Results", matches.isEmpty ? .nothing("No results") : .matches(matches))]
            copyText = matches.isEmpty ? query : matches.map(\.text).joined(separator: "\n")

        case "web_search":
            let query = tool.argument("query")
            let links = ToolReading.links(tool.structuredOutput)
            title = "Web search"
            // A query is words; every other headline is code.
            headline = query.map { Headline(text: $0, style: .prose) }
            if links.isEmpty {
                sections = [Section("Results", output.map(Section.Body.prose) ?? .nothing("No results"))]
                copyText = output ?? query ?? ""
            } else {
                tag = Self.count(links.count, "result")
                sections = [Section("Results", .links(links))]
                copyText = links.map { "\($0.title ?? "")\n\($0.url.absoluteString)" }.joined(separator: "\n\n")
            }

        case "web_fetch":
            let urls = tool.arguments?["urls"]?.items.compactMap(ToolReading.webAddress) ?? []
            title = "Web page"
            headline = urls.first.map { Headline(text: $0.absoluteString, style: .link($0)) }
            if urls.count > 1 {
                tag = Self.count(urls.count, "page")
                sections = [Section("Pages", .links(urls.map { Link(url: $0) }))]
            }
            sections.append(Section("Text", output.map(Section.Body.prose) ?? .nothing("No output")))
            copyText = output ?? urls.map(\.absoluteString).joined(separator: "\n")

        case "execute":
            let code = tool.argument("code")
            title = "Script"
            if let code { sections.append(Section("Script", .code(code))) }
            if !tool.nestedCalls.isEmpty {
                tag = Self.count(tool.nestedCalls.count, "call")
                sections.append(Section("Calls", .calls(tool.nestedCalls)))
            }
            sections.append(Section("Result", code: output, else: isRunning ? "Not finished" : "No output"))
            copyText = code ?? output ?? ""

        case "delegate_task":
            let answer = output.map(AgentNote.report)
            title = "Subagent"
            headline = tool.argument("title").map { Headline(text: $0) }
            if let task = tool.argument("task") { sections.append(Section("Task", .markdown(task))) }
            sections.append(Section("Answer", answer.map(Section.Body.markdown) ?? .nothing(isRunning ? "Not finished" : "No output")))
            copyText = answer ?? ""

        case "git", "git_clone", "git_set_base_repo":
            let fields = ToolReading.gitFields(tool)
            title = "Git"
            headline = tool.argument("url").map { Headline(text: $0) }
            if !fields.isEmpty { sections.append(Section("Request", .fields(fields))) }
            sections.append(Section("Output", code: output, else: "No output"))
            copyText = output ?? headline?.text ?? Self.text(fields)

        case "environment", "set_environment_variable", "request_network_secret":
            let fields = ToolReading.environmentFields(tool)
            title = "Environment"
            note = Self.note(tool.outcome, output: output, isDrawn: false)
            headline = tool.argument("name").map { Headline(text: $0) }
            if !fields.isEmpty { sections = [Section("Request", .fields(fields))] }
            copyText = [headline?.text, Self.text(fields)].compactMap(\.self).joined(separator: "\n")

        default:
            let arguments = tool.arguments.flatMap { $0.isEmpty ? nil : JSONValue.object($0).readable }
            sections = [
                Section("Arguments", code: arguments, else: "None"),
                Section("Output", code: output, else: "No output"),
            ]
            copyText = output ?? arguments ?? ""
        }
    }

    private mutating func setFile(_ path: String?, paths: WorkspacePaths, text: String?, label: String) {
        headline = path.map { Headline(text: $0) }
        workspacePath = path.flatMap(paths.resolve)
        viewer = text.map { .file(path: path ?? "", text: $0, label: label) }
        copyText = text ?? path ?? ""
    }

    private static func count(_ count: Int, _ noun: String) -> Tag {
        Tag(text: count == 1 ? "1 \(noun)" : "\(count) \(noun)s")
    }

    private static func text(_ fields: [Field]) -> String {
        fields.map { "\($0.label): \($0.value)" }.joined(separator: "\n")
    }

    /// `isDrawn` when the sheet shows the output, which then says the reason itself. A step that doesn't (an edit, a
    /// write, an environment change) adds it below the reason.
    private static func note(_ outcome: ToolOutcome, output: String?, isDrawn: Bool) -> String? {
        let reason: String
        switch outcome {
        case .failed(let failure): reason = failure.message
        case .interrupted(let interrupted): reason = interrupted.reason
        case .uncertain(let uncertain): reason = uncertain.reason
        case .unavailable(let why): reason = why
        case .succeeded, .running, .pending, .unknown: return nil
        }
        guard let output, !output.isBlank else { return reason }
        if isDrawn { return nil }
        return output == reason ? reason : "\(reason)\n\(output)"
    }

    // MARK: Finding the call

    private struct Found {
        let tool: ToolActivity
        /// When the result was committed; nil for a call only the live layer holds.
        var endedAt: Date?
        /// A live call's stand-in start, when nothing else says when it began.
        var seenAt: Date?
    }

    private static func find(_ id: EntryID, entries: [Entry], live: () -> LiveState) -> Found? {
        if let entry = entries.first(where: { $0.id == id }) {
            guard case .tool(let tool) = entry.body else { return nil }
            return Found(tool: tool, endedAt: entry.createdAt)
        }
        guard id.rawValue.hasPrefix(liveTag) else { return nil }
        let call = ToolCallID(String(id.rawValue.dropFirst(liveTag.count)))
        for entry in entries.reversed() {
            if case .tool(let tool) = entry.body, tool.id == call {
                return Found(tool: tool, endedAt: entry.createdAt)
            }
        }
        let live = live()
        return live.tools.first { $0.id == call }.map { Found(tool: $0, seenAt: live.message?.createdAt) }
    }

    /// The ID a row uses for a call the live layer holds, before it has an entry of its own.
    static func liveID(_ call: ToolCallID) -> EntryID { EntryID(liveTag + call.rawValue) }

    private static let liveTag = "live-"

    private static func callStart(of tool: ToolActivity, in entries: [Entry]) -> Date? {
        entries.first { entry in
            guard case .message(let message) = entry.body else { return false }
            return message.content.contains { block in
                if case .toolCall(let call) = block { call.toolCallId == tool.id } else { false }
            }
        }?.createdAt
    }
}
