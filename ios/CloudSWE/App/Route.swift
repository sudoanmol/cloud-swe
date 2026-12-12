import Foundation

/// Every place a screen can push onto the navigation stack. A screen links with `NavigationLink(value:)` or appends
/// to the path; the root view owns the one `navigationDestination(for: Route.self)`.
nonisolated enum Route: Hashable, Sendable {
    case chat(SessionID)
    /// A chat being started, named by the start's operation ID, until the started chat takes its place
    /// (`Navigator.handOver(starting:to:)`).
    case startingChat(OperationID)
    case apiKey
    case environment(name: String)
    /// A chat's steps. `turn` is the first entry of one turn to show alone; nil shows the whole chat.
    case workLog(SessionID, turn: EntryID?)
    /// One tool call's full output, named by its transcript entry.
    case commandOutput(SessionID, EntryID)
    case backgroundCommands(SessionID)
    case backgroundOutput(SessionID, commandID: String)
    case changes(SessionID)
    /// The sandbox tree at a folder. Nil is the workspace root.
    case files(SessionID, path: String?)
    /// A read-only file, scrolled to `line` when a reply linked to one.
    case fileView(SessionID, path: String, line: Int?)
}

/// The root tabs. Search is the separate round button beside the tab bar (`Tab(role: .search)`).
nonisolated enum AppTab: Hashable, Sendable {
    case inbox, chats, settings, search
}

/// What a screen presents as a sheet over itself. Each feature presents its own; this names them so a deep link or
/// the gallery can ask for one.
nonisolated enum SheetRoute: Hashable, Sendable, Identifiable {
    case newChat
    case modelPicker
    case repoPicker
    case sessionPanel(SessionID)
    case todos(SessionID)

    var id: Self { self }
}
