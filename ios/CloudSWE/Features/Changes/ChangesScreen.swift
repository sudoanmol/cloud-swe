import SwiftUI

/// Changes and its states: what changed in one of the session's repositories. It is pushed in a `NavigationStack`,
/// whose bar has the way back.
struct ChangesScreen: View {
    /// The chat's session as it is now, for its sandbox's state and its repositories.
    let session: Session
    @State private var model: ChangesModel
    @State private var isComparing = false

    init(session: Session, service: any CloudService) {
        self.init(session: session, model: ChangesModel(session: session, service: service))
    }

    init(session: Session, model: ChangesModel) {
        self.session = session
        _model = State(initialValue: model)
    }

    var body: some View {
        VStack(spacing: 0) {
            ChangesChips(session: session, model: model) { isComparing = true }
            if model.changes.value != nil, let failure = model.changes.failure {
                DSBannerCard(title: failure.sentence, style: .error(systemImage: "exclamationmark.triangle"))
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.top, DSSpacing.sm)
            }
            content
        }
        .background(DSColor.background)
        .navigationTitle("Changes")
        .toolbarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                Text("Changes")
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .accessibilityAddTraits(.isHeader)
            }
        }
        .onAppear { CodeViewerPool.shared.prepare() }
        .task(id: model.query) { await model.loadMissing() }
        .sheet(isPresented: $isComparing) {
            CompareSheet(model: model, repo: ChangesFormatting.repo(model.query.repo, in: session.repos))
        }
    }

    @ViewBuilder private var content: some View {
        if let shown = model.changes.value, !shown.changes.files.isEmpty || shown.changes.truncated {
            ChangesDiff(model: model, shown: shown)
        } else {
            // In the middle of the space under the chips, a little above its centre. It scrolls for pull to refresh.
            GeometryReader { space in
                ScrollView {
                    placeholder
                        .padding(.bottom, DSSpacing.emptyStateTop)
                        .frame(maxWidth: .infinity, minHeight: space.size.height)
                }
                .refreshable { await model.refresh() }
            }
        }
    }

    @ViewBuilder private var placeholder: some View {
        if let state = model.changes.state(workspace: session.workspace.state.known) {
            SandboxStateView(
                state: state, failureTitle: "Couldn’t load changes",
                missingTitle: ChangesFormatting.missingTitle(model.changes.failure), retry: model.refresh)
        } else {
            DSEmptyStateView(
                systemImage: "checkmark.seal.text.page", title: ChangesFormatting.emptyTitle(model.query.scope))
        }
    }
}

/// The row under the title: the repository when the session has several, what is compared, and its two sides. The
/// last two open the Compare sheet.
private struct ChangesChips: View {
    let session: Session
    let model: ChangesModel
    let compare: () -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: DSSpacing.sm) {
                if session.repos.count > 1 {
                    RepoMenuChip(repos: session.repos, model: model)
                }

                DSDropdownChip(
                    title: ChangesFormatting.scopeTitle(model.query.scope), surface: .surface, action: compare
                )
                    .accessibilityHint("Choose what to compare")

                if let sides = ChangesFormatting.sides(
                    model.query.scope, changes: model.changes.value?.changes, refs: model.refs.value)
                {
                    DSDropdownChip(title: sides.shown, isMonospaced: true, surface: .surface, action: compare)
                        .accessibilityLabel(sides.spoken)
                        .accessibilityHint("Choose what to compare")
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .scrollIndicators(.hidden)
        .padding(.top, DSSpacing.sm)
    }
}

/// Which of the session's repositories is shown, in a system menu behind a chip drawn like its neighbours.
private struct RepoMenuChip: View {
    let repos: [Repo]
    let model: ChangesModel

    var body: some View {
        Menu {
            Picker("Repository", selection: selection) {
                ForEach(repos) { repo in
                    Text(repo.path).tag(repo.path)
                }
            }
        } label: {
            DSDropdownChip(title: selection.wrappedValue, isMonospaced: true, surface: .surface)
        }
        .accessibilityLabel("Repository, \(selection.wrappedValue)")
    }

    private var selection: Binding<String> {
        Binding {
            ChangesFormatting.repo(model.query.repo, in: repos)?.path ?? ""
        } set: { path in
            model.show(repo: ChangesFormatting.repo(path, in: repos)?.base == true ? nil : path)
        }
    }
}

/// The totals, the button that folds every file, and the diff in the code viewer's own look.
private struct ChangesDiff: View {
    let model: ChangesModel
    let shown: ShownChanges

    var body: some View {
        // The diff scrolls inside its web view, so this scroll view is exactly as tall as the space: it is here for
        // pull to refresh.
        GeometryReader { space in
            ScrollView {
                VStack(spacing: 0) {
                    summary
                    CodeViewer(
                        content: shown.payload.map { .diff(payload: $0, collapsed: model.collapsed) },
                        loadingLabel: "Loading the diff",
                        onToggle: { model.collapsed.formSymmetricDifference([$0]) })
                }
                .frame(height: space.size.height)
            }
            .refreshable { await model.refresh() }
        }
        // To the bottom of the screen: the viewer's page leaves room for the home indicator under its last line.
        .ignoresSafeArea(.container, edges: .bottom)
    }

    private var summary: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.sm) {
                totals
                Spacer(minLength: DSSpacing.sm)
                foldButton
            }
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                totals
                foldButton
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.vertical, DSSpacing.sm)
        }
        .frame(minHeight: DSSize.controlCompact)
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    /// On one line, or the line counts under the file count when large text leaves no room for both.
    private var totals: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.md) {
                fileCount
                lineCounts
            }
            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                fileCount
                lineCounts
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var fileCount: some View {
        Text("^[\(shown.changes.totals.files) file](inflect: true)")
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
    }

    private var lineCounts: some View {
        DSDiffCountLabel(additions: shown.changes.totals.added, deletions: shown.changes.totals.removed)
    }

    @ViewBuilder private var foldButton: some View {
        if model.canFold {
            Button {
                model.toggleAll()
            } label: {
                Text(model.isAllFolded ? "Expand all" : "Collapse all")
                    .font(DSType.footnoteStrong)
                    .foregroundStyle(DSColor.textSecondary)
                    .frame(minHeight: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(DSPressButtonStyle())
            // The tap target reaches past the row, without making it taller.
            .padding(.vertical, -DSSpacing.xs)
        }
    }
}
