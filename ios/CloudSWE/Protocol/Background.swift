import Foundation

typealias BackgroundCommandID = Identifier<BackgroundCommand>

/// A command that runs without a tool call: started with `bash` in the background, or still going when its `bash` call returned.
/// Unless the agent is to be woken for it, the server learns of a change only when something reads the sandbox, so
/// `checkedAt` says how old the state is; a sleeping sandbox keeps its commands `running`.
nonisolated struct BackgroundCommand: Hashable, Sendable, Decodable, Identifiable {
    let id: BackgroundCommandID
    let command: String
    let cwd: String
    /// The conversation whose agent started it.
    let conversationId: ConversationID
    let startedAt: Date
    /// Null before the server first read it from the sandbox.
    var checkedAt: Date?
    var state: State

    enum State: Hashable, Sendable {
        /// Saved, and not yet seen running.
        case starting
        /// `stopping`: a stop was asked for and isn't confirmed yet.
        case running(stopping: Bool)
        case exited(Exited)
        /// Ended without an exit the server saw. It was never run again.
        case lost(Lost)
        case unknown(String)
    }

    struct Exited: Hashable, Sendable, Decodable {
        enum Termination: String, Hashable, Sendable, Decodable { case exit, stopped, timeout }
        enum StoppedBy: String, Hashable, Sendable, Decodable { case agent, user }

        let exitCode: Int
        let termination: Open<Termination>
        /// Who stopped it, when `termination` is `stopped`.
        let stoppedBy: Open<StoppedBy>?
        let endedAt: Date
    }

    struct Lost: Hashable, Sendable, Decodable {
        let reason: String
        let endedAt: Date
    }

    private enum CodingKeys: CodingKey { case id, command, cwd, conversationId, startedAt, checkedAt, state, stopping }
}

nonisolated extension BackgroundCommand {
    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(BackgroundCommandID.self, forKey: .id)
        command = try container.decode(String.self, forKey: .command)
        cwd = try container.decode(String.self, forKey: .cwd)
        conversationId = try container.decode(ConversationID.self, forKey: .conversationId)
        startedAt = try container.decode(Date.self, forKey: .startedAt)
        checkedAt = try container.decodeIfPresent(Date.self, forKey: .checkedAt)
        switch try container.decode(String.self, forKey: .state) {
        case "starting": state = .starting
        case "running": state = .running(stopping: try container.decode(Bool.self, forKey: .stopping))
        case "exited": state = .exited(try Exited(from: decoder))
        case "lost": state = .lost(try Lost(from: decoder))
        case let tag: state = .unknown(tag)
        }
    }
}

/// A command's output from `offset`: live from the sandbox while it runs (which keeps it awake), otherwise the saved tail.
nonisolated struct BackgroundOutput: Hashable, Sendable, Decodable {
    let command: BackgroundCommand
    let live: Bool
    /// Where `text` starts: the requested offset, or later when earlier output is outside the window.
    let offset: Int
    let text: String
}
