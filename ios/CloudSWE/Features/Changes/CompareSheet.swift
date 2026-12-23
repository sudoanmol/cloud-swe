import SwiftUI

/// Compare: the branch's changes against a branch, uncommitted work, or one commit. The choice is applied with the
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
                .padding(.bottom, DSSpacing.md)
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
                DSGlassCircleButton(icon: .back, appearance: .muted) { page = .comparisons }
            }
        } trailing: {
            DSGlassCircleButton(icon: .checkmark, appearance: .muted) {
                model.compare(choice)
                dismiss()
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    // MARK: Pages

    @ViewBuilder private var comparisons: some View {
        DSSectionHeader("Show")
            .padding(.top, DSSpacing.md)
            .padding(.bottom, DSSpacing.sm)

        CompareCard {
            CompareRow(isSelected: isBranch) {
                choice = .branch(base: base)
            } label: {
                title("Changes on this branch")
            }
            DSSeparator()
            CompareRow(isSelected: choice == .uncommitted) {
                choice = .uncommitted
            } label: {
                title("Uncommitted")
            }
            DSSeparator()
            CompareRow(isSelected: chosenCommit != nil, opensPage: true) {
                search = ""
                page = .commits
            } label: {
                HStack(spacing: DSSpacing.sm) {
                    title("A commit")
                    if let chosenCommit {
                        Text(ChangesFormatting.shortSHA(chosenCommit))
                            .font(DSType.code)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                }
            }
        }

        if isBranch {
            DSSectionHeader("Against")
                .padding(.top, DSSpacing.xxl)
                .padding(.bottom, DSSpacing.sm)

            CompareCard {
                CompareSearchRow(text: $search)
                DSSeparator()
                fromRefs { refs in
                    let found = ChangesFormatting.branches(refs, matching: search)
                    if found.isEmpty {
                        note(search.isEmpty ? "No branches" : "No matching refs")
                    }
                    LazyVStack(spacing: 0) {
                        ForEach(found) { ref in
                            if ref.id != found.first?.id {
                                DSSeparator()
                            }
                            branchRow(ref, isSelected: ref.name == base ?? refs.defaultBase, refs: refs)
                        }
                    }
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
                        DSSeparator()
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
                .font(DSType.code)
                .foregroundStyle(DSColor.textPrimary)
            let source = Text(ChangesFormatting.source(of: ref, in: repo))
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
            ViewThatFits(in: .horizontal) {
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                    name.lineLimit(1)
                    source.lineLimit(1)
                }
                VStack(alignment: .leading, spacing: DSSpacing.xs) {
                    name
                    source
                }
            }
        }
    }

    private func commitRow(_ commit: GitRefs.Commit) -> some View {
        CompareRow(isSelected: chosenCommit == commit.sha) {
            choice = .commit(sha: commit.sha)
        } label: {
            let sha = Text(ChangesFormatting.shortSHA(commit.sha)).font(DSType.codeSmall)
            let author = Text(commit.author).font(DSType.footnote)
            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                // Two lines keep the list short; at the largest text sizes that would cut most of a subject off.
                title(commit.subject)
                    .lineLimit(dynamicTypeSize.isAccessibilitySize ? nil : 2)
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DSSpacing.sm) {
                        sha
                        Text("·").font(DSType.footnote)
                        author.lineLimit(1)
                    }
                    VStack(alignment: .leading, spacing: DSSpacing.xs) {
                        sha
                        author
                    }
                }
                .foregroundStyle(DSColor.textSecondary)
            }
        }
    }

    /// The rows that come from the server's refs: a spinner while they load, and why they didn't.
    @ViewBuilder private func fromRefs(@ViewBuilder rows: (GitRefs) -> some View) -> some View {
        if let refs = model.refs.value {
            rows(refs)
        } else if case .failed(let error) = model.refs.state() {
            VStack(spacing: DSSpacing.sm) {
                Text(error.sentence)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .multilineTextAlignment(.center)
                DSSecondaryButton(title: "Try again", style: .outlined) {
                    Task { await model.refs.load() }
                }
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, DSSpacing.md)
        } else {
            ProgressView()
                .accessibilityLabel("Loading branches and commits")
                .frame(maxWidth: .infinity, minHeight: DSSize.menuRowHeight)
        }
    }

    private func title(_ text: String) -> some View {
        Text(text)
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(DSType.detail)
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

/// A card of rows tighter than the settings rows.
private struct CompareCard<Content: View>: View {
    @ViewBuilder let content: Content

    var body: some View {
        DSGroupedCard {
            VStack(spacing: 0) {
                content
            }
            .padding(.horizontal, DSSpacing.lg)
        }
    }
}

/// A row that is one choice: a checkmark when it is the chosen one, a chevron when it opens a list.
private struct CompareRow<Label: View>: View {
    let isSelected: Bool
    var opensPage = false
    let action: () -> Void
    @ViewBuilder let label: Label

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.md) {
                label
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                if isSelected {
                    Image(systemName: "checkmark")
                        .font(DSType.bodyStrong)
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
                if opensPage {
                    Image(systemName: "chevron.right")
                        .font(DSType.footnoteStrong)
                        .foregroundStyle(DSColor.chevron)
                        .accessibilityHidden(true)
                }
            }
            .padding(.vertical, DSSpacing.sm)
            .frame(minHeight: DSSize.menuRowHeight)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }
}

private struct CompareSearchRow: View {
    @Binding var text: String

    var body: some View {
        HStack(spacing: DSSpacing.sm) {
            Image(systemName: "magnifyingglass")
                .font(DSType.body)
                .foregroundStyle(DSColor.textTertiary)
                .accessibilityHidden(true)
            TextField("Search refs", text: $text, prompt: Text("Search refs").foregroundStyle(DSColor.textTertiary))
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .font(DSType.body)
                        .foregroundStyle(DSColor.iconMuted)
                        .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .frame(minHeight: DSSize.menuRowHeight)
    }
}
