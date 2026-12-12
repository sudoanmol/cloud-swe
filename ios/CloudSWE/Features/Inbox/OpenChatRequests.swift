import SwiftUI

/// Tells the inbox what the chat on screen says is open, as its stream brings it: a question the agent has just asked
/// counts in the badge and the Inbox without a refresh. It lives in its own view so a session event redraws only it.
struct OpenChatRequestsWatcher: View {
    let app: AppModel
    let inbox: InboxRequests

    private struct Open: Equatable {
        let session: SessionID
        let questions: [Question]
        let secretRequests: [SecretRequest]
    }

    private var open: Open? {
        guard case .chat(let id)? = app.navigator.path.last, let session = app.chat(id).store?.session else {
            return nil
        }
        return Open(session: id, questions: session.questions, secretRequests: session.secretRequests)
    }

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: open, initial: true) { _, open in
                guard let open else { return }
                inbox.note(session: open.session, questions: open.questions, secretRequests: open.secretRequests)
            }
    }
}
