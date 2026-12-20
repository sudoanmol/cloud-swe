import SwiftUI

/// One sheet on screen: a named sheet, or a screen that opens as a sheet over the chat instead of being pushed.
nonisolated enum Presented: Hashable, Sendable, Identifiable {
    case sheet(SheetRoute)
    case route(Route)

    var id: Self { self }
}

nonisolated extension Route {
    /// The chat's detail screens slide up over it, so the chat stays where it was underneath.
    var opensAsSheet: Bool {
        switch self {
        case .commandOutput, .backgroundCommands, .backgroundOutput, .device: true
        case .chat, .startingChat, .apiKey, .environment, .changes, .files, .fileView: false
        }
    }
}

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
    private(set) var presented: [Presented] = []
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

    /// Goes to a screen. One that opens as a sheet stacks on what is up; any other closes every sheet and is pushed
    /// on the current tab. A chat is held on at most one stack (`place(chat:)`).
    func open(_ route: Route) {
        if route.opensAsSheet {
            presented.append(.route(route))
            return
        }
        presented = []
        panel = nil
        if case .chat(let session) = route {
            place(chat: session, on: tab)
        } else {
            path.append(route)
        }
    }

    /// Pops the top screen of the current tab.
    func back() {
        if !path.isEmpty { path.removeLast() }
    }

    /// Takes a chat off the stack that holds it, with the screens pushed over it, whatever tab is on screen now.
    func leave(chat session: SessionID) {
        for (tab, stack) in paths {
            if let index = stack.firstIndex(of: .chat(session)) { paths[tab] = Array(stack[..<index]) }
        }
        if panel == session { panel = nil }
    }

    /// - Parameter source: the frame on screen of what opened the session panel.
    func present(_ sheet: SheetRoute, from source: CGRect? = nil) {
        if case .sessionPanel(let session) = sheet {
            panelSource = source
            panel = session
        } else {
            presented.append(.sheet(sheet))
        }
    }

    /// Closes the top sheet, or the panel when no sheet is up.
    func dismissSheet() {
        if presented.isEmpty {
            panel = nil
        } else {
            presented.removeLast()
        }
    }

    /// Closes the sheet at `depth` and every sheet over it: what a swipe down on that sheet does.
    func dismissSheets(from depth: Int) {
        if depth < presented.count { presented.removeSubrange(depth...) }
    }

    /// Pushes a chat onto the tab on screen, so back returns to where the person came from. An inbox card passes the
    /// request it is for. A chat already on top is not pushed twice.
    func open(chat session: SessionID, focusing request: String? = nil) {
        focusedRequest = request
        if case .chat(session)? = path.last { return }
        open(.chat(session))
    }

    /// Jumps to a chat from anywhere, such as a new chat or a notification: the Chats tab with only that chat open.
    /// A chat already on a stack is shown where it is instead, popped back to, so it never has two screens.
    func show(chat session: SessionID) {
        focusedRequest = nil
        presented = []
        panel = nil
        if let holder = paths.first(where: { $0.value.contains(.chat(session)) })?.key {
            tab = holder
            place(chat: session, on: holder)
        } else {
            tab = .chats
            paths[.chats] = [.chat(session)]
        }
    }

    /// Puts a chat on top of `target`'s stack and takes it off every other stack, with the screens pushed over it.
    ///
    /// One chat's screens share one `ConversationStore` and `RequestsModel`, and each screen stops them when it leaves.
    /// With the chat on two stacks, switching tabs let the hidden copy's `onDisappear` run after the shown copy's
    /// `onAppear` and stop the stream on screen. A chat lower on `target`'s own stack is popped back to, not pushed a
    /// second time, for the same reason.
    private func place(chat session: SessionID, on target: AppTab) {
        for (other, stack) in paths where other != target {
            if let index = stack.firstIndex(of: .chat(session)) { paths[other] = Array(stack[..<index]) }
        }
        let stack = paths[target, default: []]
        if let index = stack.firstIndex(of: .chat(session)) {
            paths[target] = Array(stack[...index])
        } else {
            paths[target] = stack + [.chat(session)]
        }
    }
}
