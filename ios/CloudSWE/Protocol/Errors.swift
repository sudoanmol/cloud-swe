import Foundation

/// Every JSON error the server returns: `{ "error": { "code", "message" } }`. The message is plain and safe to show.
nonisolated struct ApiError: Hashable, Sendable, Decodable {
    struct Body: Hashable, Sendable, Decodable {
        let code: Open<ApiErrorCode>
        let message: String
    }

    let error: Body
}

/// The codes the app or its sample server acts on. Read through `Open`, so any other still decodes.
nonisolated enum ApiErrorCode: String, Hashable, Sendable, Decodable {
    case invalidRequest = "invalid_request"
    case invalidCursor = "invalid_cursor"
    case unknownEnvironment = "unknown_environment"
    case environmentNotFound = "environment_not_found"
    case environmentLimit = "environment_limit"
    case secretNameConflict = "secret_name_conflict"
    case networkSecretUnfit = "network_secret_unfit"
    case networkSecretMissing = "network_secret_missing"
    case networkHostLimit = "network_host_limit"
    case notFound = "not_found"
    case sessionNotFound = "session_not_found"
    case questionNotFound = "question_not_found"
    case secretRequestNotFound = "secret_request_not_found"
    case conversationNotFound = "conversation_not_found"
    case conversationNotActive = "conversation_not_active"
    case entryNotFound = "entry_not_found"
    case attachmentNotFound = "attachment_not_found"
    case backgroundCommandNotFound = "background_command_not_found"
    case pathNotFound = "path_not_found"
    case repoNotFound = "repo_not_found"
    case refNotFound = "ref_not_found"
    case attachmentTooLarge = "attachment_too_large"
    case invalidSignInCode = "invalid_sign_in_code"
    case githubIdentityMissing = "github_identity_missing"
    case githubUnavailable = "github_unavailable"
    case operationConflict = "operation_conflict"
    case runNotActive = "run_not_active"
    case sessionBusy = "session_busy"
    case compactionRunning = "compaction_running"
    case sessionNotIdle = "session_not_idle"
    case inputQueueFull = "input_queue_full"
    case sandboxLimitReached = "sandbox_limit_reached"
    case sandboxNoMemory = "sandbox_no_memory"
    case sandboxNoMachine = "sandbox_no_machine"
    case sandboxNoStarts = "sandbox_no_starts"
    case sandboxTooMany = "sandbox_too_many"
    case sandboxDeleted = "sandbox_deleted"
    case sandboxUnreachable = "sandbox_unreachable"
    case sandboxCreationUnconfirmed = "sandbox_creation_unconfirmed"
    case modelUnavailable = "model_unavailable"
    case cancelUnconfirmed = "cancel_unconfirmed"
    case internalError = "internal_error"
}
