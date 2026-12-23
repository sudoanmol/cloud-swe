import SwiftUI

/// A change the server refused after the person left the screen that asked for it: an alert over whatever is on screen.
nonisolated struct Refusal: Hashable, Sendable {
    let title: String
    let message: String
}

/// Where the app is: the tab, each tab's stack of pushed screens, the sheets stacked on top, the chat whose panel is
/// pulled down, and a refusal to show wherever the person is now. Screens read it from the environment
/// (`@Environment(Navigator.self)`) and ask it to go somewhere; they never push or present by themselves. The app
/// shell binds its `NavigationStack`s and sheets to it. In the screen gallery it is there but drives nothing.
@Observable
final class Navigator {
    var tab: AppTab = .chats
    var paths: [AppTab: [Route]] = [:]
    /// The sheets on screen, bottom first. A sheet asked for while another is up opens over it.
    private(set) var sheets: [Route] = []
    /// The chat whose session panel is down. It is a card over the chat, not a sheet.
    private(set) var panel: SessionID?
    /// Where the title pill that opened the panel sits on screen: the panel grows out of it and shrinks back into it.
    @ObservationIgnored private(set) var panelSource: CGRect?
    /// The request an inbox card opened its chat for: the chat's request dock shows it first.
    var focusedRequest: String?
    /// Shown as an alert over the app until dismissed.
    var refusal: Refusal?

    /// The stack of the tab on screen.
    var path: [Route] {
        get { paths[tab, default: []] }
        set { paths[tab] = newValue }
    }

    /// Goes to a screen. A sheet stacks on what is up; any other screen closes every sheet and is pushed on the current
    /// tab. A chat is held on at most one stack (`place(chat:on:)`).
    func open(_ route: Route) {
        if route.isSheet {
            sheets.append(route)
            return
        }
        closeSheets()
        if case .chat(let session) = route {
            place(chat: session, on: tab)
        } else {
            path.append(route)
        }
    }

    /// Opens a chat for the request an inbox card shows.
    func open(chat session: SessionID, focusing request: String? = nil) {
        focusedRequest = request
        open(.chat(session))
    }

    /// Pops the top screen of the current tab.
    func back() {
        if !path.isEmpty { path.removeLast() }
    }

    /// Takes a chat off the stack that holds it, with the screens pushed over it, whatever tab is on screen now.
    func leave(chat session: SessionID) {
        take(.chat(session))
        if panel == session { panel = nil }
    }

    /// - Parameter source: the frame on screen of what opened the panel.
    func openPanel(of session: SessionID, from source: CGRect? = nil) {
        panelSource = source
        panel = session
    }

    /// Closes the top sheet, or the panel when no sheet is up.
    func dismissSheet() {
        if sheets.popLast() == nil { panel = nil }
    }

    /// Closes the sheet at `depth` and every sheet over it: what a swipe down on that sheet does.
    func dismissSheets(from depth: Int) {
        if depth < sheets.count { sheets.removeSubrange(depth...) }
    }

    private func closeSheets() {
        sheets = []
        panel = nil
    }

    /// Jumps to a chat from anywhere, such as a deep link: the Chats tab with only that chat open. A chat already on a
    /// stack is shown where it is instead, popped back to, so it never has two screens.
    func show(chat session: SessionID) {
        if let holder = holder(of: .chat(session)) {
            focusedRequest = nil
            closeSheets()
            tab = holder
            place(chat: session, on: holder)
        } else {
            showAlone(.chat(session))
        }
    }

    private func showAlone(_ route: Route) {
        focusedRequest = nil
        closeSheets()
        tab = .chats
        paths[.chats] = [route]
    }

    /// Puts a chat on top of `target`'s stack and takes it off every other stack, with the screens pushed over it.
    ///
    /// One chat's screens share one `ConversationStore` and `RequestsModel`, and each screen stops them when it leaves.
    /// With the chat on two stacks, switching tabs let the hidden copy's `onDisappear` run after the shown copy's
    /// `onAppear` and stop the stream on screen. A chat lower on `target`'s own stack is popped back to, not pushed a
    /// second time, for the same reason.
    private func place(chat session: SessionID, on target: AppTab) {
        take(.chat(session), except: target)
        let below = paths[target, default: []].prefix { $0 != .chat(session) }
        paths[target] = below + [.chat(session)]
    }

    private func holder(of route: Route) -> AppTab? {
        paths.first { $0.value.contains(route) }?.key
    }

    /// Takes a screen off every stack but `kept`'s, with the screens pushed over it.
    private func take(_ route: Route, except kept: AppTab? = nil) {
        for (tab, stack) in paths where tab != kept && stack.contains(route) {
            paths[tab] = Array(stack.prefix { $0 != route })
        }
    }
}

/// Where a chat that is being started goes: on screen the moment Send is pressed, then replaced in place by the chat
/// once it exists. Like any chat, it sits on at most one stack.
extension Navigator {
    func show(starting id: OperationID) {
        showAlone(.startingChat(id))
    }

    /// The started chat takes the starting screen's place on its stack. The caller turns animation off, so nothing
    /// slides. Returns false, and changes nothing, when the person has left the starting screen: the chat is not pushed
    /// on them again.
    func handOver(starting id: OperationID, to session: SessionID) -> Bool {
        guard let holder = holder(of: .startingChat(id)),
            let index = paths[holder]?.firstIndex(of: .startingChat(id))
        else { return false }
        take(.chat(session), except: holder)
        paths[holder]?[index] = .chat(session)
        return true
    }

    /// A start that ended without a chat to show: its screen leaves. When it was the screen in front and `reopensNewChat`
    /// is set, New chat opens again. A person who already left is not interrupted.
    func leave(starting id: OperationID, reopensNewChat: Bool) {
        let wasInFront = path.last == .startingChat(id) && sheets.isEmpty && panel == nil
        take(.startingChat(id))
        if wasInFront, reopensNewChat { open(.newChat) }
    }
}
