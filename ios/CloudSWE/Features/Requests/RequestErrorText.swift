import Foundation

/// Plain error copy for request submission failures. Server API messages pass through verbatim.
nonisolated enum RequestErrorText {
    static func message(for error: any Error) -> String {
        switch ServiceError(thrown: error) {
        case .api(_, let message, _): message
        case .signedOut: "You're signed out. Sign in again."
        case .noAnswer: "No connection. Check your network and try again."
        case .badAnswer: "The server sent an answer the app couldn't read. Try again."
        }
    }
}
