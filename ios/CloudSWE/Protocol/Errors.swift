import Foundation

/// Every JSON error the server returns: `{ "error": { "code", "message" } }`. The message is plain and safe to show.
nonisolated struct ApiError: Hashable, Sendable, Codable {
    struct Body: Hashable, Sendable, Codable {
        let code: Open<ApiErrorCode>
        let message: String
    }

    let error: Body
}

/// Every code the server lists in `ApiErrorCode`. Read through `Open`, so a code added later still decodes.
nonisolated enum ApiErrorCode: String, Hashable, Sendable, Codable, CaseIterable {
    case unauthorized
    case apiNotConfigured = "api_not_configured"
    case requestTooLarge = "request_too_large"
    case invalidRequest = "invalid_request"
    case invalidCursor = "invalid_cursor"
    case unknownTemplate = "unknown_template"
    case unknownEnvironment = "unknown_environment"
    case environmentNotFound = "environment_not_found"
    case environmentLimit = "environment_limit"
    case secretNameConflict = "secret_name_conflict"
    case networkSecretUnfit = "network_secret_unfit"
    case networkSecretMissing = "network_secret_missing"
    case networkHostLimit = "network_host_limit"
    case networkHeaderConflict = "network_header_conflict"
    case noEnvironment = "no_environment"
    case unknownModel = "unknown_model"
    case unsupportedProvider = "unsupported_provider"
    case notFound = "not_found"
    case sessionNotFound = "session_not_found"
    case operationNotFound = "operation_not_found"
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
    case attachmentDimensionsTooLarge = "attachment_dimensions_too_large"
    case attachmentTypeUnsupported = "attachment_type_unsupported"
    case invalidSignInCode = "invalid_sign_in_code"
    case invalidRedirect = "invalid_redirect"
    case githubIdentityMissing = "github_identity_missing"
    case githubUnavailable = "github_unavailable"
    case operationConflict = "operation_conflict"
    case runNotActive = "run_not_active"
    case sessionBusy = "session_busy"
    case compactionRunning = "compaction_running"
    case nothingToCompact = "nothing_to_compact"
    case sessionSettling = "session_settling"
    case sessionNotIdle = "session_not_idle"
    case inputQueueFull = "input_queue_full"
    case sandboxLimitReached = "sandbox_limit_reached"
    case sandboxNotReady = "sandbox_not_ready"
    case sandboxDeleted = "sandbox_deleted"
    case sandboxUnreachable = "sandbox_unreachable"
    case sandboxNotConfigured = "sandbox_not_configured"
    case sandboxCreationUnconfirmed = "sandbox_creation_unconfirmed"
    case sandboxRefused = "sandbox_refused"
    case modelUnavailable = "model_unavailable"
    case messageUnconfirmed = "message_unconfirmed"
    case cancelUnconfirmed = "cancel_unconfirmed"
    case internalError = "internal_error"
}
