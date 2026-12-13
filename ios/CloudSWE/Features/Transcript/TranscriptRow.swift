import Foundation

/// One line of the chat screen, built by `TranscriptLayout` from committed entries, the live layer and the session.
nonisolated struct TranscriptRow: Identifiable, Hashable, Sendable {
    enum Content: Hashable, Sendable {
        /// A message the person sent, with the images it attached.
        case user(text: String, images: [ImageRef])
        /// A message the server wrote for answered questions. Empty pairs mean the questions were declined.
        case answers([QuestionAnswers.Pair])
        /// "Thought for 4s": the reply began with reasoning. Nil seconds when there is nothing to measure from.
        case thought(seconds: Int?)
        /// The live reply is still in its reasoning: "Thinking", shimmering.
        case thinking
        /// A reply's markdown.
        case reply(String)
        case tool(ToolSummary)
        /// "Ran 3 commands in parallel": finished commands from one model answer.
        case commands(count: Int)
        /// A call in progress: "Running pnpm test", shimmering.
        case running(ToolSummary)
        /// A command whose outcome the server can't tell yet.
        case uncertain(command: String)
        /// "Worked for 6m 12s · 14 steps", standing in for a finished turn's steps.
        case worked(seconds: Int, steps: Int)
        /// Where earlier messages were summarised.
        case summarised
        case status(StatusLine)
        case failure(RunFailure)
    }

    /// The line under a turn that is still going.
    enum StatusLine: Hashable, Sendable {
        case working(since: Date)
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
    /// Rows of one model answer share a group, so its tool rows sit closer together.
    let group: Int
    /// The first entry of the turn this row belongs to, which the work log opens at. Nil for a row built from the
    /// live layer or the session before any turn exists.
    var turn: EntryID? = nil
    /// Set on a message sent into a running turn (`TranscriptSteer`): the badge under its bubble.
    var steer: Steer? = nil
    /// The next row is a steer with the same badge: this bubble sits close to it and leaves the badge to it.
    var joinsNextSteer = false

    /// A steered message's operation ID, read back from its row ID.
    var steerOperation: OperationID? {
        guard steer != nil, id.hasPrefix("steer-") else { return nil }
        return OperationID(String(id.dropFirst("steer-".count)))
    }

    var isToolLine: Bool {
        switch content {
        case .tool, .commands, .running, .uncertain: true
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
