import SwiftUI

/// 18b Compare: the branch's changes against a branch, uncommitted work, or one commit. The choice is applied with the
/// checkmark; swiping the sheet away keeps what was there. The sheet opens as tall as its page, and drags up.
struct CompareSheet: View {
    enum Page {
        case comparisons, commits
    }

    let model: ChangesModel
    /// The repository being compared, which says where its remote branches live.
    let repo: Repo?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var page: Page
    @State private var choice: ChangesQuery.Scope
    /// The base last picked, kept while another kind of comparison is chosen. Nil is the default one.
    @State private var base: String?
    @State private var search = ""
    @State private var headerHeight: CGFloat = DSSize.circleButton
    @State private var pageHeight: CGFloat = 420

    init(model: ChangesModel, repo: Repo?, page: Page = .comparisons) {
        self.model = model
        self.repo = repo
        _page = State(initialValue: page)
        _choice = State(initialValue: model.query.scope)
        if case .branch(let chosen) = model.query.scope {
            _base = State(initialValue: chosen)
        } else {
            _base = State(initialValue: nil)
        }
    }

    var body: some View {
        VStack(spacing: 0) {
            header
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { headerHeight = $0 }
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    switch page {
                    case .comparisons: comparisons
                    case .commits: commits
                    }
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.ms)
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { height in
                    // A search shortens the list; the sheet keeps its height while one is typed.
                    if search.isEmpty { pageHeight = height }
                }
            }
            .scrollBounceBehavior(.basedOnSize)
            .scrollDismissesKeyboard(.interactively)
        }
        .padding(.top, DSSpacing.xl)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(DSColor.background)
        .presentationDetents([.height(DSSpacing.xl + headerHeight + pageHeight), .large])
        .presentationDragIndicator(.visible)
    }

    private var header: some View {
        DSSheetHeader(title: page == .commits ? "Commit" : "Compare", showsGrabber: false) {
            if page == .commits {
                DSGlassCircleButton(.back, appearance: .muted) { page = .comparisons }
            } else {
                Color.clear
                    .frame(width: DSSize.circleButton, height: DSSize.circleButton)
            }
        } trailing: {
            DSGlassCircleButton(.checkmark, appearance: .muted) {
                model.compare(choice)
                dismiss()
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    // MARK: Pages

    @ViewBuilder private var comparisons: some View {
        sectionTitle("Show")
            .padding(.top, DSSpacing.md)

        CompareCard {
            CompareRow(isSelected: isBranch) {
                choice = .branch(base: base)
            } label: {
                title("Changes on this branch", isSelected: isBranch)
            }
            CompareSeparator()
            CompareRow(isSelected: choice == .uncommitted) {
                choice = .uncommitted
            } label: {
                title("Uncommitted", isSelected: choice == .uncommitted)
            }
            CompareSeparator()
            CompareRow(isSelected: chosenCommit != nil, opensPage: true) {
                search = ""
                page = .commits
            } label: {
                HStack(spacing: DSSpacing.ms) {
                    title("A commit", isSelected: chosenCommit != nil)
                    if let chosenCommit {
                        Text(ChangesFormatting.shortSHA(chosenCommit))
                            .font(DSType.monoBody)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                }
            }
        }

        if isBranch {
            sectionTitle("Against")
                .padding(.top, DSSpacing.xxl)

            CompareCard {
                CompareSearchRow(prompt: "Search refs", text: $search)
                fromRefs { refs in
                    let found = ChangesFormatting.branches(refs, matching: search)
                    if found.isEmpty {
                        CompareSeparator()
                        note(search.isEmpty ? "No branches" : "No matching refs")
                    }
                    LazyVStack(spacing: 0) {
                        ForEach(found) { ref in
                            CompareSeparator()
                            branchRow(ref, isSelected: ref.name == base ?? refs.defaultBase, refs: refs)
                        }
                    }
                } waiting: {
                    CompareSeparator()
                }
            }
        }
    }

    private var commits: some View {
        CompareCard {
            fromRefs { refs in
                if refs.commits.isEmpty {
                    note("No commits")
                }
                ForEach(refs.commits) { commit in
                    if commit.id != refs.commits.first?.id {
                        CompareSeparator()
                    }
                    commitRow(commit)
                }
            }
        }
        .padding(.top, DSSpacing.md)
    }

    // MARK: Rows

    private func branchRow(_ ref: GitRefs.Ref, isSelected: Bool, refs: GitRefs) -> some View {
        CompareRow(isSelected: isSelected) {
            base = ref.name == refs.defaultBase ? nil : ref.name
            choice = .branch(base: base)
        } label: {
            let name = Text(ref.name)
                .font(isSelected ? DSType.monoRow : DSType.monoBody)
                .foregroundStyle(DSColor.textPrimary)
            let source = Text(ChangesFormatting.source(of: ref, in: repo))
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.ms) {
                    name.lineLimit(1)
                    source.lineLimit(1)
                }
                VStack(alignment: .leading, spacing: DSSpacing.xxs) {
                    name
                    source
                }
            }
        }
    }

    private func commitRow(_ commit: GitRefs.Commit) -> some View {
        let isSelected = chosenCommit == commit.sha
        return CompareRow(isSelected: isSelected) {
            choice = .commit(sha: commit.sha)
        } label: {
            let sha = Text(ChangesFormatting.shortSHA(commit.sha)).font(DSType.monoSmall)
            let author = Text(commit.author).font(DSType.footnote)
            VStack(alignment: .leading, spacing: DSSpacing.xxs) {
                // Two lines keep the list short; at the largest text sizes that would cut most of a subject off.
                title(commit.subject, isSelected: isSelected)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DSSpacing.xs) {
                        sha
                        Text("·").font(DSType.footnote)
                        author.lineLimit(1)
                    }
                    VStack(alignment: .leading, spacing: DSSpacing.xxs) {
                        sha
                        author
                    }
                }
                .foregroundStyle(DSColor.textSecondary)
            }
        }
    }

    /// The rows that come from the server's refs: a spinner while they load, and why they didn't.
    @ViewBuilder private func fromRefs(
        @ViewBuilder rows: (GitRefs) -> some View, @ViewBuilder waiting: () -> some View = { EmptyView() }
    ) -> some View {
        switch model.refs {
        case .loading:
            waiting()
            ProgressView()
                .accessibilityLabel("Loading branches and commits")
                .frame(maxWidth: .infinity, minHeight: DSSize.menuRowHeight)
        case .failed(let error):
            waiting()
            VStack(spacing: DSSpacing.sm) {
                Text(SandboxReadFailedView.message(for: error))
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .multilineTextAlignment(.center)
                DSSecondaryButton("Try again", style: .outlined) {
                    Task { await model.retryRefs() }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, DSSpacing.md)
        case .loaded(let refs):
            rows(refs)
        }
    }

    private func sectionTitle(_ text: String) -> some View {
        Text(text)
            .dsSectionHeaderStyle()
            .padding(.horizontal, DSSpacing.lg)
            .padding(.bottom, DSSpacing.sm)
            .accessibilityAddTraits(.isHeader)
    }

    private func title(_ text: String, isSelected: Bool) -> some View {
        Text(text)
            .font(isSelected ? DSType.bodySemibold : DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(DSType.subheadline)
            .foregroundStyle(DSColor.textSecondary)
            .frame(maxWidth: .infinity, minHeight: DSSize.menuRowHeight, alignment: .leading)
    }

    private var isBranch: Bool {
        if case .branch = choice { true } else { false }
    }

    private var chosenCommit: String? {
        if case .commit(let sha) = choice { sha } else { nil }
    }
}
