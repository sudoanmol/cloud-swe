import SwiftUI

/// The repository picker: a pasted GitHub URL or `owner/repo`, no repository, one from an earlier chat, or any
/// repository the GitHub App can reach. `Recent` is the base repositories of the chats this phone has loaded; the full
/// list is read when the sheet opens. The field filters both lists as it is typed.
struct RepoPickerSheet: View {
    let sessions: SessionListStore
    let repositories: RemoteList<AccessibleRepository>
    @Binding var selection: RepoChoice?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var text = ""

    var body: some View {
        // Worked out once per keystroke: the field's text is all that changes as it is typed.
        let filter = RepoQuery(text)
        VStack(spacing: DSSpacing.lg) {
            DSSheetHeader(title: "Repository", showsGrabber: false) {
                DSGlassCircleButton(icon: .back, appearance: .subtle) { dismiss() }
            } trailing: {}
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.xl)

            ScrollView {
                VStack(alignment: .leading, spacing: DSSpacing.xl) {
                    field
                    if filter.isEmpty { noRepository }
                    results(filter)
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.xl)
            }
            .scrollDismissesKeyboard(.interactively)
            .refreshable { await load() }
        }
        .background(DSColor.background.ignoresSafeArea())
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task {
            if sessions.chats.state.value == nil { await sessions.chats.refresh() }
        }
        .task { await repositories.refresh() }
    }

    /// Pull to refresh reads both lists again.
    private func load() async {
        async let chats: Void = sessions.chats.refresh()
        async let repos: Void = repositories.refresh()
        _ = await (chats, repos)
    }

    private func choose(_ repo: RepoChoice?) {
        selection = repo
        dismiss()
    }

    // MARK: Field

    private var field: some View {
        HStack(spacing: DSSpacing.md) {
            if !dynamicTypeSize.isAccessibilitySize {
                Image(systemName: "magnifyingglass")
                    .font(DSType.body)
                    .foregroundStyle(DSColor.iconMuted)
                    .accessibilityHidden(true)
            }
            TextField(
                "Repository", text: $text,
                prompt: Text("Paste a GitHub URL or owner/repo").foregroundStyle(DSColor.textPlaceholder)
            )
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .keyboardType(.URL)
            .submitLabel(.done)
            .onSubmit {
                if let pasted = RepoQuery(text).pasted { choose(pasted) }
            }
            if !text.isEmpty {
                Button {
                    text = ""
                } label: {
                    Image(systemName: "xmark.circle.fill")
                        .foregroundStyle(DSColor.iconMuted)
                        .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear")
            }
        }
        .padding(.leading, DSSpacing.lg)
        .padding(.trailing, text.isEmpty ? DSSpacing.lg : DSSpacing.xs)
        .frame(minHeight: DSSize.minTapTarget)
        .background(DSColor.surface, in: Capsule())
    }

    // MARK: Rows

    private var noRepository: some View {
        DSGroupedCard {
            RepoRow(
                title: "No repository", subtitle: nil, systemImage: "cloud", hasBadge: true,
                isSelected: selection == nil
            ) { choose(nil) }
        }
    }

    /// What the field keeps, or everything while it is empty: what was pasted when it isn't in a list, then `Recent`,
    /// then the other repositories the GitHub App can reach.
    @ViewBuilder private func results(_ filter: RepoQuery) -> some View {
        let recent = RepoChoice.recent(from: sessions.chats.rows + sessions.archived.rows).filter(filter.matches)
        let others = AccessibleRepository.matching(filter, in: repositories.rows)
            .filter { repo in !recent.contains { $0.id == repo.id } }
        if let pasted = filter.pasted, !recent.contains(where: { $0.id == pasted.id }),
            !others.contains(where: { $0.id == pasted.id }) {
            DSGroupedCard { row(pasted, isLast: true) }
        }
        recents(recent, filter: filter)
        reachable(others)
        if !filter.isEmpty, filter.pasted == nil, recent.isEmpty, others.isEmpty, repositories.state.value != nil {
            note("No repository matches")
        }
    }

    @ViewBuilder private func recents(_ repos: [RepoChoice], filter: RepoQuery) -> some View {
        switch sessions.chats.state {
        case .loading:
            if filter.isEmpty { loading("Recent", label: "Loading recent repositories") }
        case .failed(let error):
            failed(error.sentence) { await sessions.chats.refresh() }
        case .loaded:
            if !repos.isEmpty {
                section("Recent") {
                    ForEach(repos) { row($0, isLast: $0.id == repos.last?.id) }
                }
            }
        }
    }

    /// A failed read says so and leaves the field and `Recent` to use.
    @ViewBuilder private func reachable(_ repos: [AccessibleRepository]) -> some View {
        switch repositories.state {
        case .loading:
            loading("Repositories", label: "Loading repositories")
        case .failed(let error):
            failed("Couldn't load your repositories", why: error.sentence) { await repositories.refresh() }
        case .loaded(let all):
            if all.isEmpty {
                note("The GitHub App can't reach any repositories yet.")
            } else if !repos.isEmpty {
                section("Repositories") {
                    LazyVStack(spacing: 0) {
                        ForEach(repos) { row($0.choice, isPrivate: $0.isPrivate, isLast: $0.id == repos.last?.id) }
                    }
                }
            }
            if repositories.failure != nil {
                note("Couldn't refresh the list. Showing the last one.")
            }
        }
    }

    private func row(_ repo: RepoChoice, isPrivate: Bool = false, isLast: Bool) -> some View {
        RepoRow(
            title: repo.title, subtitle: isPrivate ? "\(repo.owner) · Private" : repo.owner,
            systemImage: isPrivate ? "lock" : "folder", isSelected: selection?.id == repo.id, showsSeparator: !isLast
        ) { choose(repo) }
    }

    private func section(_ title: String, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader(title, alignment: .flush)
            DSGroupedCard { content() }
        }
    }

    private func loading(_ title: String, label: String) -> some View {
        section(title) {
            ProgressView()
                .frame(maxWidth: .infinity, minHeight: DSSize.rowHeight)
                .accessibilityLabel(label)
        }
    }

    private func failed(
        _ title: String, why: String? = nil, retry: @escaping () async -> Void
    ) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSBannerCard(title: title, subtitle: why, style: .error(systemImage: "exclamationmark.triangle"))
            DSSecondaryButton(title: "Try again", style: .outlined) { Task { await retry() } }
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
            .padding(.horizontal, DSSpacing.lg)
    }
}

private struct RepoRow: View {
    /// The leading icons are decoration; at accessibility sizes the names need their room.
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let subtitle: String?
    let systemImage: String
    /// The icon sits on a tinted square, as on `No repository`.
    var hasBadge = false
    let isSelected: Bool
    var showsSeparator = false
    let action: () -> Void

    private static let iconWidth: CGFloat = 20

    var body: some View {
        Button(action: action) {
            VStack(spacing: 0) {
                HStack(spacing: DSSpacing.md) {
                    if showsIcon { icon }
                    VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                        Text(title)
                            .font(DSType.body)
                            .foregroundStyle(DSColor.textPrimary)
                        if let subtitle {
                            Text(subtitle)
                                .font(DSType.detail)
                                .foregroundStyle(DSColor.textTertiary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(DSType.bodyStrong)
                            .foregroundStyle(DSColor.accent)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.horizontal, DSSpacing.lg)
                .padding(.vertical, DSSpacing.md)
                .frame(minHeight: DSSize.rowHeight)
                if showsSeparator {
                    Rectangle()
                        .fill(DSColor.surfaceSubtle)
                        .frame(height: DSSize.hairline)
                        .padding(.leading, DSSpacing.lg + (showsIcon ? Self.iconWidth + DSSpacing.md : 0))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var showsIcon: Bool { !dynamicTypeSize.isAccessibilitySize }

    @ViewBuilder private var icon: some View {
        let image = Image(systemName: systemImage)
            .font(DSType.detail)
            .accessibilityHidden(true)
        if hasBadge {
            image
                .foregroundStyle(DSColor.textTertiary)
                .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.icon, style: .continuous))
        } else {
            image
                .foregroundStyle(DSColor.textPrimary)
                .frame(width: Self.iconWidth)
        }
    }
}
