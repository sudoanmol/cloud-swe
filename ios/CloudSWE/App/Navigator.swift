import SwiftUI

/// Where the app is: the tab, each tab's stack of pushed screens, and the sheet on top. Screens read it from the
/// environment (`@Environment(Navigator.self)`) and ask it to go somewhere; they never push or present by themselves.
/// The root view binds its `NavigationStack`s and sheet to it. In the screen gallery it is there but drives nothing.
@Observable
final class Navigator {
    var tab: AppTab = .chats
    var paths: [AppTab: [Route]] = [:]
    var sheet: SheetRoute?

    /// The stack of the tab on screen.
    var path: [Route] {
        get { paths[tab, default: []] }
        set { paths[tab] = newValue }
    }

    /// Pushes a screen on the current tab.
    func open(_ route: Route) {
        path.append(route)
    }

    /// Pops the top screen of the current tab.
    func back() {
        if !path.isEmpty { path.removeLast() }
    }

    func present(_ sheet: SheetRoute) {
        self.sheet = sheet
    }

    func dismissSheet() {
        sheet = nil
    }

    /// Jumps to a chat from anywhere, such as an inbox row or a notification: the Chats tab with only that chat open.
    func show(chat session: SessionID) {
        sheet = nil
        tab = .chats
        paths[.chats] = [.chat(session)]
    }
}
