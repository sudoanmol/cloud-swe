import SwiftUI

/// 08: a pasted GitHub URL or `owner/repo`, no repository, or one from an earlier chat. No route lists repositories,
/// so `Recent` is the base repositories of the chats this phone has loaded.
struct RepoPickerSheet: View {
    let sessions: SessionListStore
    @Binding var selection: RepoChoice?

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var text = ""

    var body: some View {
        VStack(spacing: DSSpacing.lg) {
            DSSheetHeader(title: "Repository", showsGrabber: false) {
                DSGlassCircleButton(.back, appearance: .subtle) { dismiss() }
            } trailing: {
                SheetHeaderBalance()
            }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.xl)

            ScrollView {
                VStack(alignment: .leading, spacing: DSSpacing.xl) {
                    field
                    if query.isEmpty {
                        noRepository
                        recents(recentRepos)
                    } else {
                        matches
                    }
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.xl)
            }
            .scrollDismissesKeyboard(.interactively)
        }
        .background(DSColor.background.ignoresSafeArea())
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task {
            if sessions.chats.state.value == nil { await sessions.chats.refresh() }
        }
    }

    private var query: String { text.trimmingCharacters(in: .whitespacesAndNewlines) }

    private var pasted: RepoChoice? { RepoChoice(pasted: query) }

    private var recentRepos: [RecentRepo] {
        RecentRepo.list(from: sessions.chats.rows + sessions.archived.rows)
    }

    private func choose(_ repo: RepoChoice?) {
        selection = repo
        dismiss()
    }

    // MARK: Field

    private var field: some View {
        HStack(spacing: DSSpacing.ms) {
            if !dynamicTypeSize.isAccessibilitySize {
                Image(systemName: "magnifyingglass")
                    .font(DSType.rowTitle)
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
                if let pasted { choose(pasted) }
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
        .padding(.trailing, text.isEmpty ? DSSpacing.lg : DSSpacing.xxs)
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

    /// While typing: the recent repositories that fit, and what was pasted when it isn't one of them.
    @ViewBuilder private var matches: some View {
        let found = recentRepos.filter {
            $0.repo.name.localizedCaseInsensitiveContains(query) || $0.id == pasted?.id
        }
        if let pasted, !found.contains(where: { $0.id == pasted.id }) {
            DSGroupedCard {
                RepoRow(
                    title: pasted.title, subtitle: pasted.owner, systemImage: "folder",
                    isSelected: selection?.id == pasted.id
                ) { choose(pasted) }
            }
        }
        if !found.isEmpty {
            recents(found)
        } else if pasted == nil {
            Text("Not a GitHub URL or owner/repo.")
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .padding(.horizontal, DSSpacing.lg)
        }
    }

    @ViewBuilder private func recents(_ repos: [RecentRepo]) -> some View {
        switch sessions.chats.state {
        case .loading:
            section {
                ProgressView()
                    .frame(maxWidth: .infinity, minHeight: DSSize.settingsRowHeight)
                    .accessibilityLabel("Loading recent repositories")
            }
        case .failed(let error):
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                DSBannerCard(ComposerModel.message(for: error), style: .error(systemImage: "exclamationmark.triangle"))
                DSSecondaryButton("Try again", style: .outlined) {
                    Task { await sessions.chats.refresh() }
                }
            }
        case .loaded:
            if !repos.isEmpty {
                section {
                    ForEach(repos) { recent in
                        RepoRow(
                            title: recent.repo.title,
                            subtitle: "\(recent.repo.owner) · \(recent.age(now: sessions.now()))",
                            systemImage: "folder", isSelected: selection?.id == recent.id,
                            showsSeparator: recent.id != repos.last?.id
                        ) { choose(recent.repo) }
                    }
                }
            }
        }
    }

    private func section(@ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader("Recent")
            DSGroupedCard { content() }
        }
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
                    VStack(alignment: .leading, spacing: 1) {
                        Text(title)
                            .font(hasBadge ? DSType.bodyMedium : DSType.bodySemibold)
                            .foregroundStyle(DSColor.textPrimary)
                        if let subtitle {
                            Text(subtitle)
                                .font(DSType.footnote)
                                .foregroundStyle(DSColor.textTertiary)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(DSType.rowTitleSemibold)
                            .foregroundStyle(DSColor.accent)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.horizontal, DSSpacing.lg)
                .padding(.vertical, DSSpacing.ms)
                .frame(minHeight: DSSize.settingsRowHeight)
                if showsSeparator {
                    Rectangle()
                        .fill(DSColor.surfaceSubtle)
                        .frame(height: DSSize.hairline)
                        .padding(.leading, DSSpacing.lg + (showsIcon ? Self.iconWidth + DSSpacing.md : 0))
                }
            }
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.99))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var showsIcon: Bool { !dynamicTypeSize.isAccessibilitySize }

    @ViewBuilder private var icon: some View {
        let image = Image(systemName: systemImage)
            .font(DSType.subheadlineMedium)
            .accessibilityHidden(true)
        if hasBadge {
            image
                .foregroundStyle(DSColor.textTertiary)
                .frame(width: DSSize.rowIconCircle, height: DSSize.rowIconCircle)
                .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.badge, style: .continuous))
        } else {
            image
                .foregroundStyle(DSColor.textPrimary)
                .frame(width: Self.iconWidth)
        }
    }
}
