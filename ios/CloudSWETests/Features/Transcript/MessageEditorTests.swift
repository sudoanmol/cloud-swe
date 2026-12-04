import Foundation
import Testing

@testable import CloudSWE

/// 13c and 13d: an edit rewinds before the message, then sends the new text to the conversation the rewind made.
struct MessageEditorTests {
    private final class Sent {
        var messages: [(String, ConversationRef)] = []
    }

    private func rig() -> (ConversationStore, SampleService, Outbox) {
        let service = SampleService(.chats, sleep: { _ in })
        let conversation = SampleState.darkModeConversation
        let session = service.state.sessions[conversation.session]!
        let entries = service.state.entries[conversation] ?? []
        let store = ConversationStore(
            snapshot: Snapshot(
                conversationId: conversation.conversation, session: session,
                history: HistoryResponse(entries: entries, nextCursor: nil), live: .idle))
        let outbox = Outbox(
            service: service, directory: FileManager.default.temporaryDirectory.appending(path: UUID().uuidString),
            sleep: { _ in })
        return (store, service, outbox)
    }

    @Test func asksBeforeRemovingAnything() {
        let editor = MessageEditor()
        editor.requestSend()
        #expect(!editor.isConfirming)
        editor.begin("1", text: "Add a dark mode with a manual override.")
        editor.requestSend()
        #expect(editor.isConfirming)
    }

    @Test func refusesToSendAnEmptyEdit() {
        let editor = MessageEditor()
        editor.begin("1", text: "  ")
        editor.requestSend()
        #expect(!editor.isConfirming)
    }

    @Test func rewindsThenSendsTheNewText() async throws {
        let (store, service, outbox) = rig()
        let editor = MessageEditor()
        let sent = Sent()
        editor.begin("1", text: "Add a dark mode with a manual override.")
        editor.requestSend()
        await editor.commit(store: store, outbox: outbox) { text, conversation in
            sent.messages.append((text, conversation))
        }
        let rewinds = service.calls(to: .rewind)
        try #require(rewinds.count == 1)
        guard case .rewind(let request, let from) = rewinds[0] else { return }
        #expect(request.before == "1")
        #expect(from == SampleState.darkModeConversation)
        try #require(sent.messages.count == 1)
        #expect(sent.messages[0].0 == "Add a dark mode with a manual override.")
        #expect(sent.messages[0].1.conversation != SampleState.darkModeConversation.conversation)
        #expect(!editor.isEditing && !editor.isConfirming && editor.failure == nil)
    }

    @Test func keepsTheEditWhenTheRewindIsRefused() async {
        let (store, service, outbox) = rig()
        service.onNext(.rewind, .fail(.refusal(.sessionNotIdle)))
        let editor = MessageEditor()
        let sent = Sent()
        editor.begin("1", text: "Add a dark mode with a manual override.")
        await editor.commit(store: store, outbox: outbox) { text, conversation in
            sent.messages.append((text, conversation))
        }
        #expect(sent.messages.isEmpty)
        #expect(editor.isEditing)
        #expect(editor.failure != nil)
    }
}
