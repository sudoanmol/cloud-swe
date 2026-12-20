import Foundation

nonisolated enum BackgroundCommandTag {}
typealias BackgroundCommandID = Identifier<BackgroundCommandTag>

/// `BACKGROUND_LIMITS`.
nonisolated enum BackgroundLimits {
    /// Running at once in one session.
    static let running = 8
    /// Ended commands a session keeps.
    static let ended = 20
    /// `BackgroundCommand.command` is cut to this many characters.
    static let commandPreview = 1000
    /// A live output read returns at most the last this many bytes; a saved one at most `savedBytes`.
    static let liveBytes = 64_000
    static let savedBytes = 8192
}

/// A command the agent started with `bash_background`. The server learns of a change only when something reads the
/// sandbox, so `checkedAt` says how old the state is; a sleeping sandbox keeps its commands `running`.
nonisolated struct BackgroundCommand: Hashable, Sendable, Codable, Identifiable {
    let id: BackgroundCommandID
    let command: String
    let cwd: String
    /// The conversation whose agent started it.
    let conversationId: ConversationID
    let startedAt: Date
    /// Null before the server first read it from the sandbox.
    let checkedAt: Date?
    let state: State

    enum State: Hashable, Sendable {
        /// Saved, and not yet seen running. `stopping`: a stop was asked for before it started.
        case starting(stopping: Bool)
        /// `stopping`: a stop was asked for and isn't confirmed yet.
        case running(stopping: Bool)
        case exited(Exited)
        /// Ended without an exit the server saw. It was never run again.
        case lost(Lost)
        case unknown(UnknownVariant)
    }

    struct Exited: Hashable, Sendable, Codable {
        enum Termination: String, Hashable, Sendable, Codable, CaseIterable { case exit, stopped, timeout }
        enum StoppedBy: String, Hashable, Sendable, Codable, CaseIterable { case agent, user }

        let exitCode: Int
        let termination: Open<Termination>
        /// Who stopped it, when `termination` is `stopped`.
        let stoppedBy: Open<StoppedBy>?
        let endedAt: Date
    }

    struct Lost: Hashable, Sendable, Codable {
        let reason: String
        let endedAt: Date
    }

    private enum CodingKeys: String, CodingKey {
        case id, command, cwd, conversationId, startedAt, checkedAt, state, stopping
    }

    init(
        id: BackgroundCommandID, command: String, cwd: String, conversationId: ConversationID, startedAt: Date,
        checkedAt: Date?, state: State
    ) {
        self.id = id
        self.command = command
        self.cwd = cwd
        self.conversationId = conversationId
        self.startedAt = startedAt
        self.checkedAt = checkedAt
        self.state = state
    }

    init(from decoder: any Decoder) throws {
        let container = try decoder.container(keyedBy: CodingKeys.self)
        id = try container.decode(BackgroundCommandID.self, forKey: .id)
        command = try container.decode(String.self, forKey: .command)
        cwd = try container.decode(String.self, forKey: .cwd)
        conversationId = try container.decode(ConversationID.self, forKey: .conversationId)
        startedAt = try container.decode(Date.self, forKey: .startedAt)
        checkedAt = try container.decodeIfPresent(Date.self, forKey: .checkedAt)
        let tag = try container.decode(String.self, forKey: .state)
        switch tag {
        case "starting": state = .starting(stopping: try container.decode(Bool.self, forKey: .stopping))
        case "running": state = .running(stopping: try container.decode(Bool.self, forKey: .stopping))
        case "exited": state = .exited(try Exited(from: decoder))
        case "lost": state = .lost(try Lost(from: decoder))
        default: state = .unknown(try UnknownVariant(from: decoder, tag: tag))
        }
    }

    func encode(to encoder: any Encoder) throws {
        if case .unknown(let variant) = state { return try variant.encode(to: encoder) }
        var container = encoder.container(keyedBy: CodingKeys.self)
        try container.encode(id, forKey: .id)
        try container.encode(command, forKey: .command)
        try container.encode(cwd, forKey: .cwd)
        try container.encode(conversationId, forKey: .conversationId)
        try container.encode(startedAt, forKey: .startedAt)
        try container.encode(checkedAt, forKey: .checkedAt)
        switch state {
        case .starting(let stopping):
            try container.encode("starting", forKey: .state)
            try container.encode(stopping, forKey: .stopping)
        case .running(let stopping):
            try container.encode("running", forKey: .state)
            try container.encode(stopping, forKey: .stopping)
        case .exited(let exited):
            try exited.encode(to: encoder)
            try container.encode("exited", forKey: .state)
        case .lost(let lost):
            try lost.encode(to: encoder)
            try container.encode("lost", forKey: .state)
        case .unknown:
            break
        }
    }
}

/// `GET …/background-commands/:commandId/output?offset=`.
nonisolated struct BackgroundOutputQuery: Hashable, Sendable {
    /// A byte position in all the output the command has written.
    var offset: Int = 0

    var queryItems: [URLQueryItem] { [URLQueryItem(name: "offset", value: String(offset))] }
}

/// A command's output from `offset`: live from the sandbox while it runs (which keeps it awake), otherwise the saved tail.
nonisolated struct BackgroundOutput: Hashable, Sendable, Codable {
    let command: BackgroundCommand
    let live: Bool
    /// Where `text` starts: the requested offset, or later when earlier output is outside the window.
    let offset: Int
    /// Everything the command has written so far.
    let outputBytes: Int
    /// How much of what was asked for is outside the window.
    let skippedBytes: Int
    let text: String
}
