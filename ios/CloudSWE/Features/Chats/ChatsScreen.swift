import SwiftUI

/// The chips above the list. The first three filter the main list; `archived` shows the archived one.
nonisolated enum ChatChip: Hashable, Sendable, CaseIterable {
    case all, running, needsYou, archived

    var title: String {
        switch self {
        case .all: "All"
        case .running: "Running"
        case .needsYou: "Needs you"
        case .archived: "Archived"
        }
    }

    /// Nil for the archived list.
    var filter: ChatFilter? {
        switch self {
        case .all: .all
        case .running: .running
        case .needsYou: .needsYou
        case .archived: nil
        }
    }
}

/// The Chats tab: the chat list with its filter chips, and the archived list behind the last one. It is shown in
/// the tab's `NavigationStack` and asks the `Navigator` to open a chat or the new chat sheet.
struct ChatsScreen: View {
    let store: SessionListStore
    let readState: ReadState

    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var chip: ChatChip
    @State private var actions: ChatActions

    init(store: SessionListStore, readState: ReadState, chip: ChatChip = .all) {
        self.store = store
        self.readState = readState
        _chip = State(initialValue: chip)
        _actions = State(initialValue: ChatActions(store: store))
    }

    var body: some View {
        List {
            ChatChipsRow(selection: $chip, runningCount: store.runningCount)
            if let filter = chip.filter {
                MainChatRows(store: store, readState: readState, actions: actions, filter: filter, open: open)
            } else {
                ArchivedChatRows(store: store, actions: actions, open: open)
            }
        }
        .listStyle(.plain)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        .background(DSColor.background)
        .animation(reduceMotion ? nil : DSMotion.standard, value: rowIDs)
        .refreshable { await shownList.refresh() }
        // Opening the tab, and coming back to it from a chat, which refreshes the list itself as the chat closes.
        .task {
            store.foldOpenChats()
            await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter)
        }
        .task(id: chip == .archived) {
            if chip == .archived { await store.archived.refresh() }
        }
        .tabTitle("Chats")
        .toolbar { toolbar }
        .modifier(ChatAlerts(actions: actions))
    }

    private var shownList: RemoteList<SessionSummary> {
        chip == .archived ? store.archived : store.chats
    }

    private var rowIDs: [SessionID] {
        chip.filter.map { store.chats(matching: $0).map(\.id) } ?? store.archived.rows.map(\.id)
    }

    private func open(_ chat: SessionSummary) {
        readState.markRead(chat)
        navigator.open(.chat(chat.id))
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button("New chat", systemImage: "square.and.pencil") {
                navigator.present(.newChat)
            }
            .buttonStyle(.glassProminent)
            .tint(DSColor.accent)
            .disabled(store.chats.isOffline)
        }
    }
}

extension View {
    /// The title of one of the four tabs: large, on the same row as the tab's toolbar buttons, so it sits in the same
    /// place on every tab. It is the bar's leading item, not a large title: a large title rides down with the list
    /// when it is pulled to refresh, away from the buttons beside it, and the bar grew and shrank around them.
    func tabTitle(_ title: String) -> some View {
        navigationTitle(title)
            .toolbarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    ChatsLargeTitle(title)
                }
                .sharedBackgroundVisibility(.hidden)
                // The bar's own small title in the middle would say it twice.
                ToolbarItem(placement: .principal) {
                    Color.clear.accessibilityHidden(true)
                }
            }
    }

    /// The Search tab's title: a large title, which is what gives the result count its place under it
    /// (`ToolbarItemPlacement.largeSubtitle`). The tab has no button beside its title for a pull to part it from.
    func searchTabTitle(_ title: String) -> some View {
        navigationTitle(title)
            .toolbarTitleDisplayMode(.inlineLarge)
            .toolbar {
                ToolbarItem(placement: .largeTitle) {
                    ChatsLargeTitle(title)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
    }
}

/// A tab's large title in the app's colour and tracking.
struct ChatsLargeTitle: View {
    let title: String

    init(_ title: String) {
        self.title = title
    }

    var body: some View {
        Text(title)
            .dsScreenTitleStyle()
            .lineLimit(1)
            .fixedSize()
            .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
            .accessibilityAddTraits(.isHeader)
    }
}

/// The rename alert and the alert for a refused change.
private struct ChatAlerts: ViewModifier {
    @Bindable var actions: ChatActions

    func body(content: Content) -> some View {
        content
            .alert("Rename chat", isPresented: isPresent(\.renaming), presenting: actions.renaming) { chat in
                TextField("Title", text: $actions.draft)
                Button("Cancel", role: .cancel) {}
                Button("Save") {
                    Task { await actions.saveRename(of: chat) }
                }
                .disabled(!actions.canSaveRename)
            }
            .alert(
                actions.failure?.title ?? "", isPresented: isPresent(\.failure), presenting: actions.failure
            ) { _ in
                Button("OK", role: .cancel) {}
            } message: { failure in
                Text(failure.message)
            }
    }

    private func isPresent<Value>(_ value: ReferenceWritableKeyPath<ChatActions, Value?>) -> Binding<Bool> {
        Binding {
            actions[keyPath: value] != nil
        } set: { presented in
            if !presented { actions[keyPath: value] = nil }
        }
    }
}
