#if DEBUG
import Foundation

/// A session's fields as variables, to change a few of them: `session.changing { $0.run = .idle }`.
nonisolated struct SessionDraft {
    let id: SessionID
    var title: String?
    var activeConversationId: ConversationID
    var model: SessionModel
    var workspace: Workspace
    var environment: String?
    var run: RunState
    var compaction: CompactionState?
    var compactionFailure: CompactionFailure?
    var pending: [PendingInput]
    var repos: [Repo]
    var questions: [Question]
    var secretRequests: [SecretRequest]
    var todos: [Todo]
    var backgroundCommands: [BackgroundCommand]
    var usage: SessionUsage
    var archivedAt: Date?
    var createdAt: Date
    var updatedAt: Date

    init(_ session: Session) {
        id = session.id
        title = session.title
        activeConversationId = session.activeConversationId
        model = session.model
        workspace = session.workspace
        environment = session.environment
        run = session.run
        compaction = session.compaction
        compactionFailure = session.compactionFailure
        pending = session.pending
        repos = session.repos
        questions = session.questions
        secretRequests = session.secretRequests
        todos = session.todos
        backgroundCommands = session.backgroundCommands
        usage = session.usage
        archivedAt = session.archivedAt
        createdAt = session.createdAt
        updatedAt = session.updatedAt
    }

    var session: Session {
        Session(
            id: id, title: title, activeConversationId: activeConversationId, model: model, workspace: workspace,
            environment: environment, run: run, compaction: compaction, compactionFailure: compactionFailure,
            pending: pending, repos: repos, questions: questions, secretRequests: secretRequests, todos: todos,
            backgroundCommands: backgroundCommands, usage: usage, archivedAt: archivedAt, createdAt: createdAt,
            updatedAt: updatedAt)
    }
}

nonisolated extension Session {
    func changing(_ edit: (inout SessionDraft) -> Void) -> Session {
        var draft = SessionDraft(self)
        edit(&draft)
        return draft.session
    }
}
#endif
