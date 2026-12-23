import SwiftUI

/// Tells the inbox what the chat on screen says is open, as its stream brings it: a question the agent has just asked
/// counts in the badge and the Inbox without a refresh. It lives in its own view so a session event redraws only it.
struct OpenChatRequestsWatcher: View {
    let app: AppModel

    private var session: Session? {
        guard case .chat(let id)? = app.navigator.path.last else { return nil }
        return app.chat(id).store?.session
    }

    var body: some View {
        Color.clear
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: session, initial: true) { _, session in
                if let session { app.requests.note(session) }
            }
    }
}
