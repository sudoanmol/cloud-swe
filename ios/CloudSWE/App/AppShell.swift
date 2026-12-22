import SwiftUI

/// The signed-in app: the tab bar, a navigation stack per tab, the sheets and the chat's panel. Every screen asks
/// the `Navigator` to go somewhere; this view is the one place that turns a `Route` or a sheet into a screen.
struct AppShell: View {
    let app: AppModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase

    private var requests: InboxRequests { app.requests }

    var body: some View {
        @Bindable var navigator = app.navigator
        TabView(selection: $navigator.tab) {
            Tab("Inbox", systemImage: "tray", value: AppTab.inbox) {
                stack(.inbox) { InboxScreen(store: app.sessions, requests: requests, readState: app.readState) }
            }
            .badge(requests.count)
            Tab("Chats", systemImage: "bubble.left.and.bubble.right", value: AppTab.chats) {
                stack(.chats) { ChatsScreen(store: app.sessions, readState: app.readState) }
            }
            Tab("Settings", systemImage: "gearshape", value: AppTab.settings) {
                stack(.settings) {
                    SettingsScreen(
                        environmentStore: app.environments, catalogue: app.catalogue, modelKeys: app.modelKeys,
                        accountStore: app.account, auth: app.auth)
                }
            }
            Tab(value: AppTab.search, role: .search) {
                stack(.search) { SearchScreen(store: app.sessions, readState: app.readState, model: app.search) }
            }
        }
        // On iOS 27 the search tab stands apart from the others, and turns into its field when picked, only with
        // this. The field itself is the search screen's (`searchable` on the tab view draws a line under every title).
        .tabViewSearchActivation(.searchTabSelection)
        .tint(DSColor.accent)
        .modifier(SheetStack(navigator: app.navigator) { sheet($0) })
        .overlay { ChatPanel(app: app) }
        .environment(app.navigator)
        .environment(requests)
        .background {
            OpenChatRequestsWatcher(app: app, inbox: requests)
            ClosedChatsWatcher(app: app)
        }
        // The badge is right from the first frame and after the app has been away.
        .task { await requests.refresh(ifOlderThan: InboxRequests.refreshAfter) }
        // The composers name their models from it.
        .task { await app.catalogue.refresh() }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await requests.refresh(ifOlderThan: InboxRequests.refreshAfter) } }
        }
        .alert(
            app.navigator.refusal?.title ?? "",
            isPresented: Binding { app.navigator.refusal != nil } set: { if !$0 { app.navigator.refusal = nil } },
            presenting: app.navigator.refusal
        ) { _ in
            Button("OK", role: .cancel) {}
        } message: { refusal in
            Text(refusal.message)
        }
        .onOpenURL { url in
            if let session = ChatDeepLink.session(in: url) { app.navigator.show(chat: session) }
        }
    }

    private func stack(_ tab: AppTab, @ViewBuilder root: () -> some View) -> some View {
        let path = Binding {
            app.navigator.paths[tab, default: []]
        } set: { path in
            app.navigator.paths[tab] = path
        }
        return NavigationStack(path: path) {
            root()
                .background { SwipeBack() }
                .navigationDestination(for: Route.self) { RouteScreen(app: app, route: $0) }
        }
    }

    // MARK: Sheets

    @ViewBuilder private func sheet(_ presented: Presented) -> some View {
        switch presented {
        case .sheet(.newChat):
            NewChatScreen(model: app.newChat)
        case .sheet(.repoPicker):
            RepoPicker(model: app.newChat, repositories: app.repositories)
        case .sheet(.modelPicker):
            if let chat = chatPickingModel {
                ChatModelPicker(chat: chat, catalogue: app.catalogue, keys: app.modelKeys)
            } else {
                DefaultModelPickerSheet(catalogue: app.catalogue, keys: app.modelKeys)
            }
        case .sheet(.todos(let id)):
            if let store = app.chat(id).store { TodosSheet(store: store) }
        case .route(.commandOutput(let id, let entry)):
            if let store = app.chat(id).store {
                ToolDetailScreen(store: store, entryID: entry, service: app.service)
            }
        case .route(.backgroundCommands(let id)):
            if let session = app.chat(id).store?.session {
                BackgroundCommandsScreen(session: session, service: app.service)
            }
        case .route(.backgroundOutput(let id, let command)):
            BackgroundOutputScreen(sessionID: id, commandID: command, service: app.service)
        case .sheet(.sessionPanel), .route:
            // The panel is the card below, and other routes are pushed.
            EmptyView()
        }
    }

    /// The chat whose model the picker changes: the one on screen, unless New chat is up, whose chip is the default.
    private var chatPickingModel: ChatModel? {
        let navigator = app.navigator
        guard !navigator.presented.contains(.sheet(.newChat)), case .chat(let id)? = navigator.path.last else {
            return nil
        }
        return app.chat(id)
    }
}

/// A pushed screen. Its own view, so what it reads of a chat's session redraws only it, not the whole shell.
private struct RouteScreen: View {
    let app: AppModel
    let route: Route

    var body: some View {
        switch route {
        case .chat(let id):
            ChatHost(app: app, chat: app.chat(id))
        case .startingChat(let id):
            StartingChatHost(app: app, id: id)
        case .apiKey(let provider):
            APIKeyScreen(provider: provider, store: app.modelKeys)
                .toolbarVisibility(.hidden, for: .tabBar)
        case .environment(let name):
            EnvironmentScreen(store: app.environments, name: name)
                .toolbarVisibility(.hidden, for: .tabBar)
        case .files(let id, let path):
            FilesScreen(service: app.service, session: id, path: path, workspace: workspace(of: id))
                .toolbarVisibility(.hidden, for: .tabBar)
        case .fileView(let id, let path, let line):
            FileViewScreen(
                service: app.service, session: id, path: path, lines: line.map { $0...$0 },
                workspace: workspace(of: id)
            )
            .toolbarVisibility(.hidden, for: .tabBar)
        case .changes(let id):
            if let session = app.chat(id).store?.session {
                ChangesScreen(session: session, service: app.service)
                    .toolbarVisibility(.hidden, for: .tabBar)
            }
        case .commandOutput, .backgroundCommands, .backgroundOutput:
            // These open as sheets (`Route.opensAsSheet`), so nothing pushes them.
            EmptyView()
        }
    }

    /// The sandbox's state as the chat last heard it, so a file screen knows whether its read has to wake it.
    private func workspace(of id: SessionID) -> Workspace.State? {
        app.chat(id).store?.session?.workspace.state.known
    }
}

/// The chat's session panel over the app. Its own view, so a session update while it is down redraws only it.
///
/// The scrim and the card are what comes and goes, inside a stack that is always there: a transition on a view
/// inside a container that is itself inserted never runs, and the whole container fades instead.
private struct ChatPanel: View {
    let app: AppModel

    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    var body: some View {
        ZStack(alignment: .top) {
            if let id = app.navigator.panel, let session = app.chat(id).store?.session {
                DSColor.scrim
                    .ignoresSafeArea()
                    .onTapGesture { app.navigator.dismissSheet() }
                    .accessibilityLabel("Close")
                    .accessibilityAddTraits(.isButton)
                    .transition(.opacity)
                SessionPanelSheet(session: session, service: app.service)
                    .padding(.top, DSSpacing.xs)
                    .environment(\.panelSource, app.navigator.panelSource)
                    .accessibilityAddTraits(.isModal)
                    .accessibilityAction(.escape) { app.navigator.dismissSheet() }
                    .transition(reduceMotion ? .opacity : .panelGrowth)
            }
        }
        .animation(reduceMotion ? nil : DSMotion.sheet, value: app.navigator.panel)
    }
}

/// Leaving a chat marks it read as far as it got, and shows the run state it ended on without waiting for the tab's
/// own refresh. It lives in its own view so a push or a pop redraws only it.
private struct ClosedChatsWatcher: View {
    let app: AppModel

    /// The chats open in any tab.
    private var openChats: [SessionID] {
        app.navigator.paths.values.flatMap { $0 }.compactMap { if case .chat(let id) = $0 { id } else { nil } }
    }

    var body: some View {
        Color.clear
            .frame(width: 0, height: 0)
            .allowsHitTesting(false)
            .accessibilityHidden(true)
            .onChange(of: openChats) { before, after in
                let left = before.filter { !after.contains($0) }
                guard !left.isEmpty else { return }
                left.forEach(app.chatClosed)
                Task { await app.sessions.refreshLoaded(ifOlderThan: SessionListStore.chatClosedRefreshAfter) }
            }
    }
}

/// The repository picker over New chat: the repository goes to the new chat's choices.
private struct RepoPicker: View {
    @Bindable var model: NewChatModel
    let repositories: RepositoriesStore

    var body: some View {
        RepoPickerSheet(sessions: model.sessions, repositories: repositories, selection: $model.repo)
    }
}

/// The model picker in a chat: the choice is the chat's model, changed on the server as it is picked.
private struct ChatModelPicker: View {
    let chat: ChatModel
    let catalogue: ModelCatalogue
    let keys: ModelKeyStore

    var body: some View {
        ModelPickerSheet(
            choice: Binding {
                chat.modelChoice
            } set: { choice in
                if let choice { chat.pick(choice) }
            }, catalogue: catalogue, keys: keys)
    }
}
