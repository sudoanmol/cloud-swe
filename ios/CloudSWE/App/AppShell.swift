import SwiftUI

/// The signed-in app: the tab bar, a navigation stack per tab, the sheets and the chat's panel. Every screen asks
/// the `Navigator` to go somewhere; `RouteScreen` is the one place that turns a `Route` into a screen.
struct AppShell: View {
    let app: AppModel

    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        @Bindable var navigator = app.navigator
        TabView(selection: $navigator.tab) {
            Tab("Inbox", systemImage: "tray", value: AppTab.inbox) {
                stack(.inbox) { InboxScreen(store: app.sessions, requests: app.requests, readState: app.readState) }
            }
            .badge(app.requests.count)
            Tab("Chats", systemImage: "bubble.left.and.bubble.right", value: AppTab.chats) {
                stack(.chats) { ChatsScreen(store: app.sessions, readState: app.readState) }
            }
            Tab("Settings", systemImage: "gearshape", value: AppTab.settings) {
                stack(.settings) { SettingsScreen(app: app) }
            }
            Tab(value: AppTab.search, role: .search) {
                stack(.search) { SearchScreen(store: app.sessions, readState: app.readState, model: app.search) }
            }
        }
        // On iOS 27 the search tab stands apart from the others, and turns into its field when picked, only with
        // this. The field itself is the search screen's (`searchable` on the tab view draws a line under every title).
        .tabViewSearchActivation(.searchTabSelection)
        .alert(
            navigator.refusal?.title ?? "", isPresented: Binding(isPresent: $navigator.refusal),
            presenting: navigator.refusal
        ) { _ in
            Button("OK", role: .cancel) {}
        } message: { refusal in
            Text(refusal.message)
        }
        // After the alert, so its button is purple too.
        .tint(DSColor.accent)
        .modifier(SheetStack(navigator: navigator) { RouteScreen(app: app, route: $0) })
        .overlay { ChatPanel(app: app) }
        .environment(navigator)
        .background {
            OpenChatRequestsWatcher(app: app)
            ClosedChatsWatcher(app: app)
        }
        // The badge is right from the first frame and after the app has been away.
        .task { await app.requests.refresh(ifOlderThan: InboxRequests.refreshAfter) }
        // The composers name their models from it.
        .task { await app.catalogue.answer.refresh() }
        // Coming back to the app shows the chats as they are now (nothing polls while it is in front).
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { Task { await app.becameActive() } }
        }
        .onOpenURL { url in
            if let session = ChatDeepLink.session(in: url) { navigator.show(chat: session) }
        }
    }

    private func stack(_ tab: AppTab, @ViewBuilder root: () -> some View) -> some View {
        let navigator = app.navigator
        let path = Binding { navigator.paths[tab, default: []] } set: { navigator.paths[tab] = $0 }
        return NavigationStack(path: path) {
            root()
                .background { SwipeBack() }
                .navigationDestination(for: Route.self) { route in
                    RouteScreen(app: app, route: route).toolbarVisibility(.hidden, for: .tabBar)
                }
        }
    }
}

/// Shows the navigator's sheet at `depth`, and gives that sheet the same modifier one deeper, so sheets stack as
/// far as the navigator asks.
private struct SheetStack<Sheet: View>: ViewModifier {
    let navigator: Navigator
    var depth = 0
    @ViewBuilder let sheet: (Route) -> Sheet

    func body(content: Content) -> some View {
        content.sheet(item: item) { route in
            sheet(route)
                .modifier(SheetStack(navigator: navigator, depth: depth + 1, sheet: sheet))
                .environment(navigator)
        }
    }

    private var item: Binding<Route?> {
        Binding {
            navigator.sheets.indices.contains(depth) ? navigator.sheets[depth] : nil
        } set: { shown in
            if shown == nil { navigator.dismissSheets(from: depth) }
        }
    }
}

/// A pushed screen or a sheet. Its own view, so what it reads of a chat's session redraws only it, not the whole shell.
private struct RouteScreen: View {
    let app: AppModel
    let route: Route

    @DefaultModelChoice private var defaultModel

    var body: some View {
        @Bindable var newChat = app.newChat
        switch route {
        case .chat(let id):
            // A deep link can put one chat in another's place on the stack, where SwiftUI would keep the old screen.
            ChatHost(app: app, chat: app.chat(id)).id(id)
        case .startingChat(let id):
            StartingChatHost(app: app, id: id)
        case .apiKey(let provider):
            APIKeyScreen(provider: provider, store: app.modelKeys)
        case .environment(let name):
            EnvironmentScreen(store: app.environments, name: name)
        case .files(let id, let path):
            FilesScreen(service: app.service, session: id, path: path, workspace: workspace(of: id))
        case .fileView(let id, let path, let line):
            FileViewScreen(
                service: app.service, session: id, path: path, lines: line.map { $0...$0 },
                workspace: workspace(of: id))
        case .changes(let id):
            if let session = app.chat(id).store?.session { ChangesScreen(session: session, service: app.service) }
        case .newChat:
            NewChatScreen(model: newChat)
        case .repoPicker:
            RepoPickerSheet(sessions: app.sessions, repositories: app.repositories, selection: $newChat.repo)
        case .modelPicker:
            ModelPickerSheet(choice: pickedModel, catalogue: app.catalogue, keys: app.modelKeys)
        case .todos(let id):
            if let store = app.chat(id).store { TodosSheet(store: store) }
        case .commandOutput(let id, let entry):
            if let store = app.chat(id).store { ToolDetailScreen(store: store, entryID: entry, service: app.service) }
        case .backgroundCommands(let id):
            if let session = app.chat(id).store?.session {
                BackgroundCommandsScreen(session: session, service: app.service)
            }
        case .backgroundOutput(let id, let command):
            BackgroundOutputScreen(sessionID: id, commandID: command, service: app.service)
        }
    }

    /// The sandbox's state as the chat last heard it, so a file screen knows whether its read has to wake it.
    private func workspace(of id: SessionID) -> Workspace.State? {
        app.chat(id).store?.session?.workspace.state.known
    }

    /// The picker changes the model of the chat on screen. Without one, or with New chat over it, it is the default.
    private var pickedModel: Binding<ModelChoice?> {
        if !app.navigator.sheets.contains(.newChat), case .chat(let id)? = app.navigator.path.last {
            let chat = app.chat(id)
            return Binding { chat.modelChoice } set: { if let choice = $0 { chat.pick(choice) } }
        }
        return Binding { app.catalogue.offered(defaultModel) } set: { if let choice = $0 { defaultModel = choice } }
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
            .accessibilityHidden(true)
            .onChange(of: openChats) { before, after in
                let left = before.filter { !after.contains($0) }
                guard !left.isEmpty else { return }
                left.forEach(app.chatClosed)
                Task { await app.sessions.refreshLoaded(ifOlderThan: SessionListStore.chatClosedRefreshAfter) }
            }
    }
}

/// A link into the app: `com.anmolhurkat.cloudswe:/chat/<sessionId>` opens that chat on the Chats tab. Any other link,
/// such as the sign-in redirect, is not one.
nonisolated enum ChatDeepLink {
    static func session(in url: URL) -> SessionID? {
        guard url.scheme?.lowercased() == AppConfig.linkScheme else { return nil }
        // `scheme:/chat/id` has the path `/chat/id`. `scheme://chat/id` reads `chat` as a host.
        var parts = url.pathComponents.filter { $0 != "/" }
        if let host = url.host(percentEncoded: false), !host.isEmpty { parts.insert(host, at: 0) }
        guard parts.count == 2, parts[0] == "chat", !parts[1].isEmpty else { return nil }
        return SessionID(parts[1])
    }
}

extension Binding where Value == Bool {
    /// True while there is a value, which setting false clears: for an alert about one thing.
    init<Wrapped>(isPresent value: Binding<Wrapped?>) {
        self.init { value.wrappedValue != nil } set: { if !$0 { value.wrappedValue = nil } }
    }
}
