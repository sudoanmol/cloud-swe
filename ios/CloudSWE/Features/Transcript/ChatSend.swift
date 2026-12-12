import Foundation
import Observation

/// Sends a message the normal way, with its text and the images it names, to the conversation given. The composer
/// owns sending; the chat screen calls it for Try again, with images already on the server.
typealias ChatSend = @MainActor (RetryMessage, ConversationRef) async throws -> Void

/// A plain sentence for a failed call. The server's own messages are safe to show as they are.
nonisolated enum ChatErrorText {
    static func message(for error: any Error) -> String {
        switch error as? ServiceError {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again, then try again."
        case .noAnswer: "Couldn't reach the server. Check your connection, then try again."
        case .badAnswer, nil: "Something went wrong. Try again in a moment."
        }
    }
}
