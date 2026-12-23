import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct ChatModelTests {
    /// The sample account's finished chat. Nothing here sends, so its outbox folder is never made.
    private func makeChat(
        _ service: SampleService, catalogue: ModelCatalogue? = nil, sessions: SessionListStore? = nil
    ) -> ChatModel {
        ChatModel(
            id: SampleState.darkModeChat.id, service: service, catalogue: catalogue ?? ModelCatalogue(service: service),
            sessions: sessions ?? SessionListStore(service: service),
            outbox: Outbox(service: service, directory: .temporaryDirectory.appending(path: UUID().uuidString)),
            drafts: ComposerDrafts())
    }

    @Test func aListedChatOpensWithItsRowsTitleAndNoRequest() async {
        let service = SampleService(.chats)
        let sessions = SessionListStore(service: service)
        await sessions.chats.refresh()
        let chat = makeChat(service, sessions: sessions)
        await chat.open()
        #expect(chat.listed?.title == "Dark mode for the scoreboard")
        #expect(chat.store?.conversation.conversation == SampleState.darkModeChat.activeConversationId)
        #expect(service.calls(to: .session).isEmpty)
    }

    @Test func aChatThatCannotBeFoundSaysWhyAndCanBeTriedAgain() async {
        let service = SampleService(.chats)
        service.onNext(.session, .fail(.refusal(.sessionNotFound)))
        let chat = makeChat(service)
        await chat.open()
        #expect(chat.store == nil)
        #expect(chat.failure == "That session doesn't exist. It may have been removed.")
        await chat.open()
        #expect(chat.store != nil)
        #expect(chat.failure == nil)
    }

    /// The composer's chip opens the picker before the chat's session has arrived. A pick then would be made without
    /// knowing the chat's model, and could move it to another one.
    @Test func aPickWaitsUntilTheChatsModelIsKnown() async throws {
        let service = SampleService(.chats)
        let catalogue = ModelCatalogue(service: service)
        await catalogue.answer.refresh()
        let chat = makeChat(service, catalogue: catalogue)
        await chat.open()
        #expect(chat.modelChoice == nil)
        chat.pick(Sample.carbon(.high))
        #expect(chat.modelChoice == nil)

        chat.store?.start()
        try await waitUntil { chat.store?.session != nil }
        chat.store?.stop()
        #expect(chat.modelName == "Opus 5.6")
        chat.pick(Sample.carbon(.high))
        #expect(chat.modelName == "Gemini 4 Carbon")
        try await waitUntil { !service.calls(to: .updateSession).isEmpty }
        #expect(service.calls(to: .updateSession).count == 1)
    }

    @Test func aRefusedModelChangePutsTheOldModelBackAndSaysWhy() async throws {
        let service = SampleService(.chats)
        let catalogue = ModelCatalogue(service: service)
        await catalogue.answer.refresh()
        let chat = makeChat(service, catalogue: catalogue)
        await chat.open()
        chat.store?.start()
        try await waitUntil { chat.store?.session != nil }
        chat.store?.stop()
        service.onNext(.updateSession, .fail(.refusal(.modelUnavailable)))
        chat.pick(Sample.carbon(.high))
        #expect(chat.modelName == "Gemini 4 Carbon")
        try await waitUntil { chat.composer.notice != nil }
        #expect(chat.composer.notice == "Add your API key in Settings, then try again.")
        #expect(chat.modelName == "Opus 5.6")
    }
}
