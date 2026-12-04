import SwiftUI

/// 18 Changes: diffs on a session's branch, uncommitted work, or a single commit, with scope/ref comparison and
/// collapse/expand controls. Loads on open and on pull to refresh only; never polls.
struct ChangesScreen: View {
    @Environment(Navigator.self) private var navigator
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var model: ChangesModel
    @State private var isShowingCompare = false
    @State private var isDiffReady = false

    init(model: ChangesModel) {
        _model = State(initialValue: model)
    }

    init(
        sessionID: SessionID,
        service: any CloudService,
        workspaceState: Workspace.State? = nil,
        repos: [Repo] = []
    ) {
        _model = State(
            initialValue: ChangesModel(
                sessionID: sessionID,
                service: service,
                workspaceState: workspaceState,
                repos: repos
            )
        )
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            chipsRow
            content
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task { await model.loadIfNeeded() }
        .onChange(of: model.state.value == nil) { _, isEmpty in
            if isEmpty { isDiffReady = false }
        }
        .sheet(isPresented: $isShowingCompare) {
            CompareSheet(model: model)
        }
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: DSSpacing.ms) {
            DSGlassCircleButton(.back) { navigator.back() }

            Text("Changes")
                .font(DSType.rowTitleSemibold)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .frame(maxWidth: .infinity)
                .accessibilityAddTraits(.isHeader)

            Color.clear
                .frame(width: DSSize.circleButton, height: DSSize.circleButton)
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xxs)
    }

    // MARK: Scope, comparison & repository chips

    private var chipsRow: some View {
        ScrollView(.horizontal) {
            HStack(spacing: DSSpacing.sm) {
                DSDropdownChip(
                    ChangesFormatting.scopeChipTitle(model.scope),
                    surface: .surface
                ) {
                    if model.canOpenCompare {
                        isShowingCompare = true
                    }
                }
                .accessibilityHint("Choose what to compare")

                if let comparison = model.comparisonLabel {
                    ComparisonDropdownChip(label: comparison) {
                        if model.canOpenCompare {
                            isShowingCompare = true
                        }
                    }
                }

                if model.showsRepoChip, let active = model.activeRepo {
                    repositoryMenu(active: active)
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .scrollIndicators(.hidden)
        .padding(.top, DSSpacing.ms)
    }

    private func repositoryMenu(active: Repo) -> some View {
        Menu {
            ForEach(model.repos) { repo in
                Button {
                    model.selectRepo(repo.path)
                } label: {
                    if repo.path == active.path {
                        Label(ChangesFormatting.repoName(repo), systemImage: "checkmark")
                    } else {
                        Text(ChangesFormatting.repoName(repo))
                    }
                }
            }
        } label: {
            HStack(spacing: DSSpacing.xs) {
                Text(ChangesFormatting.repoName(active))
                    .font(DSType.monoCode)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(1)

                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(DSColor.textTertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.dropdownChipHeight)
            .background(DSColor.surface, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Repository, \(ChangesFormatting.repoName(active))")
    }

    // MARK: Body

    @ViewBuilder
    private var content: some View {
        switch model.state {
        case .loading:
            centeredStateScrollView(refreshable: !model.isWaking) {
                if model.isWaking {
                    SandboxWakingView()
                } else {
                    ProgressView()
                        .tint(DSColor.accent)
                        .accessibilityLabel("Loading changes")
                }
            }

        case .failed(let error):
            centeredStateScrollView(refreshable: error.code != .sandboxDeleted) {
                SandboxReadErrorView(error: error, fallbackTitle: "Couldn\u{2019}t load changes") {
                    Task { await model.refresh() }
                }
            }

        case .loaded(let changes) where changes.files.isEmpty:
            centeredStateScrollView(refreshable: true) {
                DSEmptyStateView(
                    systemImage: "checkmark.seal.text.page",
                    title: ChangesFormatting.emptyTitle(for: model.scope)
                )
            }

        case .loaded(let changes):
            ScrollView {
                VStack(spacing: 0) {
                    summaryBar(changes: changes)

                    ZStack {
                        CodeDiffView(
                            files: model.diffFiles,
                            collapsed: $model.collapsedPaths,
                            footer: model.footer,
                            strings: ChangesFormatting.diffStrings,
                            onReady: { isDiffReady = true }
                        )

                        if !isDiffReady {
                            ProgressView()
                                .tint(DSColor.accent)
                                .accessibilityLabel("Rendering diff")
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .containerRelativeFrame(.vertical)
            }
            .scrollIndicators(.hidden)
            .refreshable { await model.refresh() }
        }
    }

    private func summaryBar(changes: Changes) -> some View {
        let totals = changes.totals
        return Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: DSSpacing.xxs) {
                    summaryCounts(totals: totals)
                    if model.canToggleCollapseAll {
                        collapseAllButton
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            } else {
                HStack(spacing: DSSpacing.sm) {
                    summaryCounts(totals: totals)
                    Spacer(minLength: DSSpacing.sm)
                    if model.canToggleCollapseAll {
                        collapseAllButton
                    }
                }
            }
        }
        .padding(.horizontal, DSSpacing.contentMargin)
        .padding(.top, DSSpacing.xxs)
        .padding(.bottom, DSSpacing.xxs)
    }

    private func summaryCounts(totals: Changes.Totals) -> some View {
        HStack(spacing: DSSpacing.md) {
            Text(ChangesFormatting.fileCount(totals.files))
                .font(DSType.caption)
                .foregroundStyle(DSColor.textSecondary)

            HStack(spacing: DSSpacing.xs) {
                Text("+\(ChangesFormatting.formattedCount(totals.added))")
                    .foregroundStyle(DSColor.statusSuccessText)
                Text("\u{2212}\(ChangesFormatting.formattedCount(totals.removed))")
                    .foregroundStyle(DSColor.statusError)
            }
            .font(DSType.monoCode)
            .monospacedDigit()
        }
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(
            "\(ChangesFormatting.fileCount(totals.files)), \(totals.added) lines added, \(totals.removed) lines removed"
        )
    }

    private var collapseAllButton: some View {
        Button {
            model.toggleCollapseAll()
        } label: {
            Text(model.areAllCollapsed ? "Expand all" : "Collapse all")
                .font(DSType.captionMedium)
                .foregroundStyle(DSColor.textSecondary)
                .frame(minHeight: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
    }

    @ViewBuilder
    private func centeredStateScrollView<StateContent: View>(
        refreshable: Bool,
        @ViewBuilder content: () -> StateContent
    ) -> some View {
        let scroll = ScrollView {
            VStack {
                Spacer(minLength: DSSpacing.xl)
                content()
                    .padding(.bottom, 72)
                Spacer(minLength: DSSpacing.xl)
            }
            .frame(maxWidth: .infinity)
            .containerRelativeFrame(.vertical)
        }
        .scrollBounceBehavior(.basedOnSize)

        if refreshable {
            scroll.refreshable { await model.refresh() }
        } else {
            scroll
        }
    }
}

/// Surface-styled monospaced comparison chip (`retry-429 → origin/main ⌄`) with a secondary arrow tint.
private struct ComparisonDropdownChip: View {
    let label: ComparisonChipLabel
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.xs) {
                labelView
                    .font(DSType.monoCode)
                    .lineLimit(1)

                Image(systemName: "chevron.down")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(DSColor.textTertiary)
                    .accessibilityHidden(true)
            }
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.dropdownChipHeight)
            .background(DSColor.surface, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .accessibilityLabel(label.accessibilityText)
        .accessibilityHint("Choose what to compare")
    }

    @ViewBuilder
    private var labelView: some View {
        switch label {
        case .range(let from, let to):
            HStack(spacing: DSSpacing.xxs) {
                Text(from)
                    .foregroundStyle(DSColor.textPrimary)
                Text("\u{2192}")
                    .foregroundStyle(DSColor.textSecondary)
                Text(to)
                    .foregroundStyle(DSColor.textPrimary)
            }
        case .single(let value):
            Text(value)
                .foregroundStyle(DSColor.textPrimary)
        }
    }
}
