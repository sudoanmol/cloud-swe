import Testing

@testable import CloudSWE

/// A chat's screens share one stream and one request model, and each screen stops them when it leaves, so a chat is
/// held on at most one navigation stack.
@MainActor
struct NavigatorTests {
    private let chat = SessionID("aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa")
    private let other = SessionID("bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb")

    @Test func anInboxCardTakesTheChatOffTheChatsTab() {
        let navigator = Navigator()
        navigator.open(.chat(chat))
        navigator.open(.changes(chat))
        navigator.tab = .inbox

        navigator.open(chat: chat, focusing: "request-1")

        #expect(navigator.paths[.inbox] == [.chat(chat)])
        #expect(navigator.paths[.chats] == [])
        #expect(navigator.focusedRequest == "request-1")
    }

    @Test func aSearchResultTakesTheChatOffTheOtherTabs() {
        let navigator = Navigator()
        navigator.open(.chat(other))
        navigator.open(.chat(chat))
        navigator.tab = .search

        navigator.open(.chat(chat))

        #expect(navigator.paths[.search] == [.chat(chat)])
        #expect(navigator.paths[.chats] == [.chat(other)])
    }

    @Test func aDeepLinkShowsAChatWhereItAlreadyIs() {
        let navigator = Navigator()
        navigator.tab = .inbox
        navigator.open(chat: chat)
        navigator.open(.files(chat, path: nil))
        navigator.present(.sessionPanel(chat))

        navigator.show(chat: chat)

        #expect(navigator.tab == .inbox)
        #expect(navigator.paths[.inbox] == [.chat(chat)])
        #expect(navigator.paths[.chats, default: []].isEmpty)
        #expect(navigator.panel == nil)
    }

    @Test func aDeepLinkToAChatOnNoStackOpensItAloneOnChats() {
        let navigator = Navigator()
        navigator.open(.chat(other))
        navigator.tab = .settings

        navigator.show(chat: chat)

        #expect(navigator.tab == .chats)
        #expect(navigator.paths[.chats] == [.chat(chat)])
    }

    @Test func aChatLowerOnTheSameStackIsPoppedBackToNotPushedAgain() {
        let navigator = Navigator()
        navigator.open(.chat(chat))
        navigator.open(.chat(other))

        navigator.open(.chat(chat))

        #expect(navigator.path == [.chat(chat)])
    }

    @Test func aChatOnTopIsNotPushedTwice() {
        let navigator = Navigator()
        navigator.open(chat: chat)
        navigator.open(chat: chat)

        #expect(navigator.path == [.chat(chat)])
    }

    @Test func leavingAChatTakesItOffItsStackWhereverThePersonIs() {
        let navigator = Navigator()
        navigator.open(.chat(other))
        navigator.open(.chat(chat))
        navigator.open(.changes(chat))
        navigator.tab = .settings
        navigator.open(.apiKey)

        navigator.leave(chat: chat)

        #expect(navigator.paths[.chats] == [.chat(other)])
        #expect(navigator.paths[.settings] == [.apiKey], "the screen on top elsewhere stays")
    }
}
