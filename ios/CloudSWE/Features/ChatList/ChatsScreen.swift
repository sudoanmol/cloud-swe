import SwiftUI

/// The chips above the list. The first three filter the main list; `archived` shows the archived one.
nonisolated enum ChatFilter: String, CaseIterable {
    case all = "All"
    case running = "Running"
    case needsYou = "Needs you"
    case archived = "Archived"
}

/// The Chats tab: the chat list with its filter chips, and the archived list behind the last one. It is shown in
/// the tab's `NavigationStack` and asks the `Navigator` to open a chat or the new chat sheet.
struct ChatsScreen: View {
    let store: SessionListStore
    let readState: ReadState
    @State var filter = ChatFilter.all

    @Environment(Navigator.self) private var navigator
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @State private var renaming: ChatRename?

    var body: some View {
        let actions = ChatActions(store: store, navigator: navigator)
        List {
            chips
            ChatRows(store: store, readState: readState, filter: filter, actions: actions, renaming: $renaming)
        }
        .listStyle(.plain)
        .environment(\.defaultMinListRowHeight, 0)
        .scrollContentBackground(.hidden)
        .background(DSColor.background)
        .animation(reduceMotion ? nil : DSMotion.standard, value: store.chats(matching: filter).map(\.id))
        .refreshable { await (filter == .archived ? store.archived : store.chats).refresh() }
        // Opening the tab, and coming back to it from a chat, which refreshes the list itself as the chat closes.
        .task {
            store.foldOpenChats()
            await store.chats.refresh(ifOlderThan: SessionListStore.foregroundRefreshAfter)
        }
        .task(id: filter == .archived) {
            if filter == .archived { await store.archived.refresh() }
        }
        .tabTitle("Chats")
        .toolbar { toolbar }
        .renameAlert($renaming, actions: actions)
    }

    /// They scroll sideways when large text makes them wider than the screen.
    private var chips: some View {
        DSFilterChipBar {
            ForEach(ChatFilter.allCases, id: \.self) { chip in
                DSFilterChip(
                    title: chip.rawValue, count: chip == .running ? store.runningCount : 0, isSelected: chip == filter
                ) {
                    filter = chip
                }
            }
        }
        // Buttons in a row would otherwise take the row's tap.
        .buttonStyle(.borderless)
        .chatListChrome()
    }

    @ToolbarContentBuilder private var toolbar: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Button("New chat", systemImage: "square.and.pencil") {
                navigator.open(.newChat)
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
                    Text(title)
                        .dsScreenTitleStyle()
                        .lineLimit(1)
                        .fixedSize()
                        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
                        .accessibilityAddTraits(.isHeader)
                }
                .sharedBackgroundVisibility(.hidden)
                // The bar's own small title in the middle would say it twice.
                ToolbarItem(placement: .principal) {
                    Color.clear.accessibilityHidden(true)
                }
            }
    }
}
