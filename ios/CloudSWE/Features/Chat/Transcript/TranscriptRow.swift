import Foundation

/// One line of the chat screen, built by `TranscriptRows` from committed entries, the live layer and the session.
nonisolated struct TranscriptRow: Identifiable, Hashable, Sendable {
    enum Content: Hashable, Sendable {
        /// A message the person sent, with the images it attached.
        case user(text: String, images: [ImageRef])
        /// A message the server wrote for answered questions. Empty pairs mean the questions were declined.
        case answers([QuestionAnswers.Pair])
        /// What another chat's agent sent.
        case note(AgentNote)
        case thought(Thought)
        /// A reply's markdown.
        case reply(String)
        case tool(Call)
        case group(ToolGroup)
        /// A command whose outcome the server can't tell yet.
        case uncertain(command: String)
        case fold(Fold)
        /// Where earlier messages were summarised.
        case summarised
        case status(StatusLine)
        case failure(RunFailure)
    }

    /// The model's reasoning, opening in place to the whole text.
    struct Thought: Hashable, Sendable {
        /// Markdown. Empty when the provider kept it to itself (redacted thinking).
        let text: String
        /// The model is still writing it.
        let isLive: Bool
        var isExpanded = false

        /// What the collapsed row reads: a leading heading or the first sentence.
        var line: String { ThoughtLine.of(text) }

        /// Only a finished thought with words in it opens.
        var canExpand: Bool { !isLive && !line.isEmpty }
    }

    struct Call: Hashable, Sendable {
        let summary: ToolSummary
        /// The entry its detail opens: the call's own, or `ToolDetail.liveID(_:)` while the live layer holds it.
        let opens: EntryID
        let isLive: Bool
    }

    /// Calls made one after another with no words between them, as one line that opens in place to them.
    struct ToolGroup: Hashable, Sendable {
        /// "Read 3 files and ran 2 commands" (`ToolGroupSummary`).
        let summary: String
        let count: Int
        /// What the group is doing now, while it is the running turn's newest work: "Running pnpm test", or
        /// "Thinking". Nil once its calls have settled.
        let activity: String?
        /// The first line of the thought the model is writing now, under "Thinking".
        let thought: String?
        /// Its newest call failed.
        let failed: Bool
        let isExpanded: Bool

        var isLive: Bool { activity != nil }
    }

    /// A finished run's work folded into one line. A message steered into the run splits it: the work after the steer
    /// folds under its own line. While the turn runs, the line ticks above its work and doesn't fold.
    struct Fold: Hashable, Sendable {
        enum Kind: Hashable, Sendable {
            /// The running turn, counted from its clock start (`TranscriptTiming.clockStart`).
            case working(since: Date)
            /// The whole run's time, on the line before its first steer.
            case worked(seconds: Int)
            /// The work after a steer.
            case continued(seconds: Int)
            /// The person stopped the run.
            case stopped(seconds: Int)
        }

        let kind: Kind
        var isExpanded = false

        /// Only a finished run's line opens; the running turn shows its work already.
        var canExpand: Bool {
            if case .working = kind { false } else { true }
        }

        /// - Parameter now: the time a running turn's line counts to.
        func label(now: Date) -> String {
            switch kind {
            case .working(let since): "Working for \(TranscriptFormat.duration(Int(now.timeIntervalSince(since))))"
            case .worked(let seconds): "Worked for \(TranscriptFormat.duration(seconds))"
            case .continued(let seconds): "Continued for \(TranscriptFormat.duration(seconds))"
            case .stopped(let seconds): "You stopped after \(TranscriptFormat.duration(seconds))"
            }
        }
    }

    /// The line under a turn that is still going.
    enum StatusLine: Hashable, Sendable {
        /// Only when nothing else on screen says that the model is working.
        case thinking
        case stopping
        /// The server is waiting out a provider failure.
        case retrying(Open<RunFailureCode>, at: Date)
        case compacting
        /// The run has ended, and the next starts by itself.
        case waiting(Open<WaitReason>)
        /// An unknown command outcome is being checked.
        case checking
    }

    enum RunFailure: Hashable, Sendable {
        /// A passing failure: offers Try again.
        case transient(message: String)
        /// The model key was rejected.
        case key
        /// The provider's policy check blocked the request.
        case refused

        init(_ code: RunFailureCode?) {
            switch code {
            case .auth: self = .key
            case .refused: self = .refused
            case .overloaded: self = .transient(message: "The model provider is overloaded.")
            case .rateLimited: self = .transient(message: "The model provider is limiting requests.")
            case .billing:
                self = .transient(message: "The model provider refused the key's billing. Check your account there.")
            case .contextOverflow: self = .transient(message: "This chat ran out of room for the model.")
            case .unfinished:
                self = .transient(message: "The model stopped before it was done. Its answers were empty or cut off.")
            case .internal, .unknown, nil:
                self = .transient(message: "Something went wrong talking to the model.")
            }
        }
    }

    typealias Steer = TranscriptSteer.State

    let id: String
    var content: Content
    /// The entry this row comes from; nil for rows made from the live layer or the session.
    let entry: EntryID?
    /// Set on a message sent into a running turn: the badge under its bubble.
    var steer: Steer?
    /// The next row is a steer with the same badge: this bubble sits close to it and leaves the badge to it.
    var joinsNextSteer = false

    /// A quiet row of the agent's work, set tight against the next.
    var isWork: Bool {
        switch content {
        case .tool, .group, .uncertain, .thought, .fold, .status: true
        default: false
        }
    }

    /// Folds into a finished run's line, unless it is the run's last words.
    var folds: Bool {
        switch content {
        case .reply, .thought, .tool: true
        default: false
        }
    }

    /// A message of the person's, the server's answer on their behalf, or another agent's.
    var isMessage: Bool {
        switch content {
        case .user, .answers, .note: true
        default: false
        }
    }

    var isReply: Bool {
        if case .reply = content { true } else { false }
    }

    /// Already says the model is at work: a reply streaming, or a thought or call running.
    var isLive: Bool {
        switch content {
        case .reply: entry == nil
        case .thought(let thought): thought.isLive
        case .tool(let call): call.isLive
        case .group(let group): group.isLive
        default: false
        }
    }
}

nonisolated enum TranscriptFormat {
    /// "48s", "1m 48s", "2m 05s", "1h 04m".
    static func duration(_ seconds: Int) -> String {
        if seconds < 60 { return "\(max(0, seconds))s" }
        if seconds < 3600 { return String(format: "%dm %02ds", seconds / 60, seconds % 60) }
        return String(format: "%dh %02dm", seconds / 3600, seconds % 3600 / 60)
    }

    /// "0:24", "1:05".
    static func countdown(_ seconds: Int) -> String {
        String(format: "%d:%02d", seconds / 60, seconds % 60)
    }
}

/// The one line a collapsed thought shows, as T3 Code picks it (`liveThoughtLine`): a leading `**Heading**` when the
/// thought opens with one, else its first sentence, with the markdown taken out so it reads as plain words.
nonisolated enum ThoughtLine {
    static func of(_ markdown: String) -> String {
        let heading = group(1, of: heading, in: markdown)
        var text = heading ?? markdown
        for (pattern, template) in replacements {
            let range = NSRange(text.startIndex..., in: text)
            text = pattern.stringByReplacingMatches(in: text, range: range, withTemplate: template)
        }
        text = text.trimmingCharacters(in: .whitespaces)
        return heading == nil ? group(0, of: firstSentence, in: text) ?? text : text
    }

    private static let heading = regex(#"^\s*\*\*([^*\r\n]+)\*\*[ \t]*\r?(?:\n|$)"#)
    private static let replacements: [(NSRegularExpression, String)] = [
        // Links and images keep their words; headings, list markers and quotes lose their marks.
        (regex(#"!?\[([^\]]*)\]\([^)]*\)"#), "$1"),
        (regex(#"(?m)^[ \t]*(?:#{1,6}|[-*+>]|\d+\.)[ \t]+"#), ""),
        // Bold and italic pairs keep their words; a lone `**`, as in a glob (`src/**`), stays.
        (regex(#"\*\*(?=\S)([^*\n]+?)(?<=\S)\*\*"#), "$1"),
        (regex(#"(^|[^\w*])\*(?!\s)([^*\n]+)(?<!\s)\*(?![\w*])"#), "$1$2"),
        (regex(#"(^|\W)_(?![\s_])([^_\n]+)(?<![\s_])_(?!\w)"#), "$1$2"),
        (regex(#"`+|~~"#), ""),
        (regex(#"\s+"#), " "),
    ]
    /// A sentence ends at a stop followed by a space; CJK sentences end in full-width marks with no space after.
    private static let firstSentence = regex(#"^.*?(?:[.?!]["'”’)]?(?=\s)|[。！？]["'”’）」』]?)"#)

    private static func regex(_ pattern: String) -> NSRegularExpression {
        // The patterns are constants, so one that doesn't compile is a mistake in this file.
        try! NSRegularExpression(pattern: pattern)
    }

    private static func group(_ group: Int, of regex: NSRegularExpression, in text: String) -> String? {
        regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text))
            .flatMap { Range($0.range(at: group), in: text) }
            .map { String(text[$0]) }
    }
}
