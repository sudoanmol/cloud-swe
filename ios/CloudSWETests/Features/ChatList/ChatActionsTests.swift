import Foundation
import SwiftUI
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChatActionsTests {
    private let service = SampleService(.chats)
    private let navigator = Navigator()
    private let chat = SampleState.darkModeChat

    private func load() async -> (ChatActions, SessionListStore) {
        let store = SessionListStore(service: service, now: { Sample.now })
        await store.chats.refresh()
        return (ChatActions(store: store, navigator: navigator), store)
    }

    private func title(in store: SessionListStore) -> String? {
        store.chats.rows.first { $0.id == chat.id }?.title
    }

    // MARK: Rename

    @Test func renamingStartsFromTheTitleSendsNothingForNoChangeAndSavesTheTrimmedTitle() async {
        let (actions, store) = await load()
        let rename = ChatRename(chat.id, title: chat.title)
        #expect(rename.draft == "Dark mode for the scoreboard")
        #expect(rename.newTitle != nil)

        // Unchanged, then blank: neither is sent.
        await actions.save(rename)
        rename.draft = "   "
        #expect(rename.newTitle == nil)
        await actions.save(rename)
        #expect(service.calls(to: .updateSession).isEmpty)

        rename.draft = "  \(String(repeating: "a", count: 100))  "
        await actions.save(rename)
        #expect(title(in: store) == String(repeating: "a", count: SessionLimits.title))
        #expect(navigator.refusal == nil)
    }

    @Test func aRefusedRenameSaysWhyAndKeepsTheTitle() async {
        let (actions, store) = await load()
        service.onNext(.updateSession, .fail(.refusal(.invalidRequest)))
        let rename = ChatRename(chat.id, title: chat.title)
        rename.draft = "Another title"
        await actions.save(rename)
        #expect(navigator.refusal?.title == "Couldn't rename the chat")
        #expect(title(in: store) == "Dark mode for the scoreboard")
    }

    // MARK: Archive

    @Test func archivingMovesTheChat() async {
        let (actions, store) = await load()
        await store.archived.refresh()
        await actions.archive(chat.id)
        #expect(navigator.refusal == nil)
        #expect(!store.chats.rows.contains { $0.id == chat.id })
        #expect(store.archived.rows.contains { $0.id == chat.id })
    }

    @Test func aRefusedArchiveKeepsTheChatAndSaysWhy() async {
        let (actions, store) = await load()
        service.onNext(.archiveSession, .fail(.refusal(.sessionNotIdle)))
        await actions.archive(chat.id)
        #expect(store.chats.rows.contains { $0.id == chat.id })
        #expect(navigator.refusal?.title == "Couldn't archive the chat")
        #expect(navigator.refusal?.message.contains("still working") == true)
    }

    @Test func unarchivingPutsTheChatBackInChats() async {
        let (actions, store) = await load()
        await store.archived.refresh()
        await actions.archive(chat.id)
        await actions.unarchive(chat.id)
        #expect(navigator.refusal == nil)
        #expect(store.chats.rows.contains { $0.id == chat.id })
        #expect(!store.archived.rows.contains { $0.id == chat.id })
    }

    // MARK: Compact

    @Test func compactionSwallowsAlreadyRunningAndReportsOtherRefusals() async {
        let (actions, _) = await load()
        let model = AppModel.sample(service).chat(chat.id)
        await model.open()

        service.onNext(.compact, .fail(.refusal(.compactionRunning)))
        await actions.compact(model)
        #expect(navigator.refusal == nil)
        #expect(!model.isCompacting)

        service.onNext(.compact, .fail(.refusal(.sandboxUnreachable)))
        await actions.compact(model)
        #expect(navigator.refusal != nil)
        #expect(!model.isCompacting)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ChatsScreenTests {
    @Test func theNextPageLoadsAsTheEndComesIntoView() async throws {
        var state = SampleState.chats
        state.pageSize = 2
        let service = SampleService(state)
        let store = SessionListStore(service: service, now: { Sample.now })
        let screen = OnScreen(
            NavigationStack { ChatsScreen(store: store, readState: .sample()) }.environment(Navigator()))
        try await screen.wait("the last chat") {
            screen.labels.contains { $0.contains("Audit the sandbox_not_ready path") }
        }
        #expect(service.calls(to: .sessions).count == 3)
    }
}
