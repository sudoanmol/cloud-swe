import CoreGraphics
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

    @Test func sheetsAndPanelStackDismissAndClearOnPush() {
        let navigator = Navigator()
        let source = CGRect(x: 10, y: 20, width: 100, height: 30)
        navigator.open(chat: chat, focusing: "req-1")
        navigator.present(.sessionPanel(chat), from: source)
        #expect(navigator.panel == chat)
        #expect(navigator.panelSource == source)
        #expect(navigator.presented.isEmpty)

        navigator.open(.backgroundCommands(chat))
        navigator.open(.backgroundOutput(chat, commandID: "bg-1"))
        navigator.present(.newChat)
        #expect(navigator.presented.count == 3)
        #expect(navigator.path == [.chat(chat)])

        navigator.dismissSheets(from: 99)
        #expect(navigator.presented.count == 3)
        navigator.dismissSheets(from: 1)
        #expect(navigator.presented == [.route(.backgroundCommands(chat))])

        navigator.dismissSheet()
        #expect(navigator.presented.isEmpty)
        #expect(navigator.panel == chat)
        navigator.dismissSheet()
        #expect(navigator.panel == nil)

        navigator.present(.sessionPanel(chat))
        navigator.open(.commandOutput(chat, EntryID("1")))
        navigator.open(.changes(chat))
        #expect(navigator.presented.isEmpty)
        #expect(navigator.panel == nil)
        #expect(navigator.path == [.chat(chat), .changes(chat)])

        navigator.back()
        #expect(navigator.path == [.chat(chat)])
        navigator.back()
        navigator.back()
        #expect(navigator.path.isEmpty)
    }

    @Test func leavingAChatTakesItOffItsStackWhereverThePersonIs() {
        let navigator = Navigator()
        navigator.open(.chat(other))
        navigator.open(.chat(chat))
        navigator.open(.changes(chat))
        navigator.tab = .settings
        navigator.open(.apiKey(.google))

        navigator.leave(chat: chat)

        #expect(navigator.paths[.chats] == [.chat(other)])
        #expect(navigator.paths[.settings] == [.apiKey(.google)], "the screen on top elsewhere stays")
    }
}
