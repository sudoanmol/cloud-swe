import Foundation

/// Every place a screen can ask the `Navigator` to go. `AppShell` turns each into its screen.
nonisolated enum Route: Hashable, Sendable, Identifiable {
    case chat(SessionID)
    /// A chat being started, named by the start's operation ID, until the started chat takes its place
    /// (`Navigator.handOver(starting:to:)`).
    case startingChat(OperationID)
    case apiKey(ModelProvider)
    case environment(name: String)
    case changes(SessionID)
    /// The sandbox tree at a folder. Nil is the workspace root.
    case files(SessionID, path: String?)
    /// A read-only file, scrolled to `line` when a reply linked to one.
    case fileView(SessionID, path: String, line: Int?)
    case newChat, modelPicker, repoPicker
    case todos(SessionID)
    /// One tool call's full output, named by its transcript entry.
    case commandOutput(SessionID, EntryID)
    case backgroundCommands(SessionID)
    case backgroundOutput(SessionID, commandID: String)

    var id: Self { self }

    /// Slides up over what is on screen, which stays where it was underneath, instead of being pushed.
    var isSheet: Bool {
        switch self {
        case .chat, .startingChat, .apiKey, .environment, .changes, .files, .fileView: false
        case .newChat, .modelPicker, .repoPicker, .todos, .commandOutput, .backgroundCommands, .backgroundOutput: true
        }
    }
}

/// The root tabs. Search is the separate round button beside the tab bar (`Tab(role: .search)`).
nonisolated enum AppTab: Hashable, Sendable {
    case inbox, chats, settings, search
}
