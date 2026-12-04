import SwiftUI

/// 17 Work log: the chat's steps, oldest first, with each step's outcome and a way into its output. A command opens
/// 12; a step that made several calls opens them in place. The sheet follows the live layer, so it changes while a
/// run goes.
struct WorkLogScreen: View {
    @Environment(Navigator.self) private var navigator
    @Environment(\.openURL) private var openURL

    let store: ConversationStore
    /// The time a running step counts to. The gallery fixes it.
    let clock: () -> Date
    /// Start times for live calls, when the screen is built with them; otherwise it notes when it first sees each.
    let fixedStarts: [ToolCallID: Date]?

    @State private var seenStarts: [ToolCallID: Date] = [:]

    init(
        store: ConversationStore, clock: @escaping () -> Date = Date.init,
        liveStarts: [ToolCallID: Date]? = nil
    ) {
        self.store = store
        self.clock = clock
        fixedStarts = liveStarts
    }

    var body: some View {
        Group {
            if WorkLogLayout.isWorking(session: store.session, live: store.live) {
                TimelineView(.periodic(from: .now, by: 1)) { _ in content(now: clock()) }
            } else {
                content(now: clock())
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(DSColor.surface)
        .presentationDetents([.fraction(0.80), .large])
        .presentationDragIndicator(.hidden)
        .presentationBackground(DSColor.surface)
        .presentationCornerRadius(DSRadius.sheet)
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: store.live.tools.map(\.id), initial: true) { _, ids in noteStarts(ids) }
    }

    private func content(now: Date) -> some View {
        let log = WorkLogLayout.log(
            entries: store.entries, live: store.live, session: store.session, now: now,
            liveStarts: fixedStarts ?? seenStarts)
        return VStack(spacing: 0) {
            DSSheetHeader(title: "Work log", subtitle: log.summary.text) { navigator.dismissSheet() }
                .padding(.horizontal, DSSpacing.contentMargin)
                .padding(.bottom, DSSpacing.md)

            if log.steps.isEmpty {
                DSEmptyStateView(
                    isLoading: store.session == nil,
                    title: store.session == nil ? "Loading the steps" : "No steps yet")
                    .frame(maxHeight: .infinity)
            } else {
                steps(log.steps)
            }
        }
    }

    private func steps(_ steps: [WorkLogLayout.Step]) -> some View {
        ScrollView {
            LazyVStack(spacing: 0) {
                Rectangle()
                    .fill(DSColor.separatorSubtle)
                    .frame(height: DSSize.hairline)
                ForEach(steps) { step in
                    WorkLogRowView(step: step, entries: entries, actions: actions)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.bottom, DSSpacing.xxl)
        }
        .scrollIndicators(.hidden)
    }

    /// Every committed entry, by ID, for a row that opens its calls.
    private var entries: [EntryID: Entry] {
        Dictionary(store.entries.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
    }

    private var actions: WorkLogActions {
        WorkLogActions(
            openCommand: { entry in
                if let session = store.session {
                    navigator.open(.commandOutput(session.id, entry))
                }
            },
            openFile: { path in
                guard let session = store.session,
                    let workspace = WorkLogPaths.workspace(path, in: session)
                else { return }
                navigator.open(.fileView(session.id, path: workspace, line: nil))
            },
            openLink: { url in openURL(url) })
    }

    private func noteStarts(_ ids: [ToolCallID]) {
        let now = clock()
        var starts = seenStarts.filter { ids.contains($0.key) }
        for id in ids where starts[id] == nil { starts[id] = now }
        if starts != seenStarts { seenStarts = starts }
    }
}
