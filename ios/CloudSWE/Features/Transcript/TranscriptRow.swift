import Foundation

/// One line of the chat screen, built by `TranscriptLayout` from committed entries, the live layer and the session.
nonisolated struct TranscriptRow: Identifiable, Hashable, Sendable {
    enum Content: Hashable, Sendable {
        /// A message the person sent, with the images it attached.
        case user(text: String, images: [ImageRef])
        /// A message the server wrote for answered questions. Empty pairs mean the questions were declined.
        case answers([QuestionAnswers.Pair])
        /// The model's reasoning: its first line, opening in place to the whole thought.
        case thought(Thought)
        /// A reply's markdown.
        case reply(String)
        /// One tool call: a call on its own, or one of an open group's.
        case tool(Call)
        /// Tool calls in a row, as one line: "Read 3 files and ran 2 commands". Opens in place to its calls.
        case group(ToolGroup)
        /// A command whose outcome the server can't tell yet.
        case uncertain(command: String)
        /// "Worked for 2m 14s": a finished turn's work, folded into one line that opens in place. "Working for 12s"
        /// where the running turn's work starts, under the same row ID.
        case fold(Fold)
        /// Where earlier messages were summarised.
        case summarised
        case status(StatusLine)
        case failure(RunFailure)
    }

    /// A thought, as its row shows it.
    struct Thought: Hashable, Sendable {
        /// The whole thought, as markdown. Empty when the provider kept it to itself (redacted thinking).
        let text: String
        /// The model is still writing it: "Thinking", shimmering, with its first line as it arrives.
        let isLive: Bool
        /// Open in place to the whole text.
        var isExpanded: Bool
        /// What the collapsed row reads: a leading heading or the first sentence (`ThoughtLine`). Worked out once,
        /// when the row is built, since the row's view reads it on every pass.
        let line: String

        init(text: String, isLive: Bool, isExpanded: Bool = false) {
            self.text = text
            self.isLive = isLive
            self.isExpanded = isExpanded
            line = ThoughtLine.of(text)
        }

        /// "Thinking" while the model writes it, "Thought" after.
        var label: String { isLive ? "Thinking" : "Thought" }

        /// Only a finished thought with words in it opens.
        var canExpand: Bool { !isLive && !line.isEmpty }
    }

    /// One tool call, as its line shows it.
    struct Call: Hashable, Sendable {
        let summary: ToolSummary
        /// The entry its detail opens: the call's own, or `ToolDetail.liveID(_:)` while the live layer holds it.
        let opens: EntryID
        /// Still running: "Running pnpm test", shimmering.
        let isLive: Bool
    }

    /// Calls made one after another with no words between them, folded into one line.
    struct ToolGroup: Hashable, Sendable {
        /// "Read 3 files and ran 2 commands" (`ToolGroupSummary`).
        let summary: String
        /// How many calls it holds.
        let count: Int
        /// The committed entries it stands for, oldest first.
        let entries: [EntryID]
        /// What the group is doing now, while it is the running turn's newest work: "Running pnpm test", or
        /// "Thinking". Nil once its calls have settled.
        let activity: String?
        /// The first line of the thought the model is writing now, under "Thinking".
        let thought: String?
        /// Its newest call failed.
        let failed: Bool
        var isExpanded = false

        var isLive: Bool { activity != nil }
    }

    /// A finished run's work folded into one line. A message steered into the run splits it: the work after the steer
    /// folds under its own line. While the turn runs, the line ticks above its work and doesn't fold.
    struct Fold: Hashable, Sendable {
        enum Kind: Hashable, Sendable {
            /// "Working for 12s": the running turn, counted from its clock start (`TranscriptTiming.clockStart`).
            case working(since: Date)
            /// "Worked for 2m 14s": the whole run's time, on the line before its first steer.
            case worked(seconds: Int)
            /// "Continued for 1m 02s": the work after a steer.
            case continued(seconds: Int)
            /// "You stopped after 40s": the person stopped the run.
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
            case .working(let since): "Working for \(TranscriptFormat.duration(max(0, Int(now.timeIntervalSince(since)))))"
            case .worked(let seconds): "Worked for \(TranscriptFormat.duration(seconds))"
            case .continued(let seconds): "Continued for \(TranscriptFormat.duration(seconds))"
            case .stopped(let seconds): "You stopped after \(TranscriptFormat.duration(seconds))"
            }
        }
    }

    /// The line under a turn that is still going.
    enum StatusLine: Hashable, Sendable {
        /// The model is working and nothing else on screen says so: no reply streaming, no thought or call running.
        case thinking
        case stopping
        /// Pi is waiting out a provider failure.
        case retrying(Open<RunFailureCode>, at: Date)
        /// Compacting earlier messages.
        case compacting
        /// An unknown command outcome is being checked.
        case checking
        /// The sandbox is starting.
        case starting
    }

    /// How the last run failed.
    enum RunFailure: Hashable, Sendable {
        /// A passing failure: offers Try again.
        case transient(message: String)
        /// The model key was rejected.
        case key
        /// The provider's policy check blocked the request.
        case refused
    }

    let id: String
    let content: Content
    /// The entry this row comes from; nil for rows made from the live layer or the session.
    let entry: EntryID?
    /// Set on a message sent into a running turn (`TranscriptSteer`): the badge under its bubble.
    var steer: Steer? = nil
    /// The next row is a steer with the same badge: this bubble sits close to it and leaves the badge to it.
    var joinsNextSteer = false

    /// A steered message's operation ID, read back from its row ID.
    var steerOperation: OperationID? {
        guard steer != nil, id.hasPrefix("steer-") else { return nil }
        return OperationID(String(id.dropFirst("steer-".count)))
    }

    /// A quiet row of the agent's work, set tight against the next: a thought, a call, a group, the turn's fold line,
    /// or the line under a running turn.
    var isWork: Bool {
        switch content {
        case .tool, .group, .uncertain, .thought, .fold, .status: true
        default: false
        }
    }
}

nonisolated extension TranscriptRow.RunFailure {
    init(_ failure: RunState.Failure) {
        switch failure.code.known {
        case .auth: self = .key
        case .refused: self = .refused
        case .overloaded: self = .transient(message: "The model provider is overloaded. Nothing was lost.")
        case .rateLimited: self = .transient(message: "The model provider is limiting requests. Nothing was lost.")
        case .billing:
            self = .transient(message: "The model provider refused the key's billing. Check your Anthropic account.")
        case .contextOverflow:
            self = .transient(message: "This chat ran out of room for the model. Nothing was lost.")
        case .internal, .unknown, nil:
            self = .transient(message: "Something went wrong talking to the model. Nothing was lost.")
        }
    }
}
