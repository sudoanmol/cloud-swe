import Foundation

/// A link into the app: `com.anmolhurkat.cloudswe:/chat/<sessionId>` opens that chat on the Chats tab. Any other link,
/// such as the sign-in redirect, is not one.
nonisolated enum ChatDeepLink {
    static let scheme = "com.anmolhurkat.cloudswe"

    static func session(in url: URL) -> SessionID? {
        guard url.scheme?.lowercased() == scheme else { return nil }
        // `scheme:/chat/id` has the path `/chat/id`. `scheme://chat/id` reads `chat` as a host.
        var parts = url.pathComponents.filter { $0 != "/" }
        if let host = url.host(percentEncoded: false), !host.isEmpty { parts.insert(host, at: 0) }
        guard parts.count == 2, parts[0] == "chat", !parts[1].isEmpty else { return nil }
        return SessionID(parts[1])
    }
}
