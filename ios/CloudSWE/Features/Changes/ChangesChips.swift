import SwiftUI

/// The row under the title: the repository when the session has several, what is compared, and its two sides. The
/// last two open the Compare sheet.
struct ChangesChips: View {
    let session: Session
    let model: ChangesModel
    let compare: () -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: DSSpacing.sm) {
                if session.repos.count > 1 {
                    RepoMenuChip(repos: session.repos, model: model)
                }

                DSDropdownChip(ChangesFormatting.scopeTitle(model.query.scope), surface: .surface, action: compare)
                    .accessibilityHint("Choose what to compare")

                if let sides = ChangesFormatting.sides(
                    model.query.scope, changes: model.changes.value, refs: model.refs.value)
                {
                    DSDropdownChip(sides.shown, isMonospaced: true, surface: .surface, action: compare)
                        .accessibilityLabel(sides.spoken)
                        .accessibilityHint("Choose what to compare")
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
        .scrollIndicators(.hidden)
        .padding(.top, DSSpacing.xs)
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
            HStack(spacing: DSSpacing.xs) {
                Text(selection.wrappedValue)
                    .font(DSType.codeSmall)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(1)
                Image(systemName: "chevron.down")
                    .font(DSType.badge)
                    .foregroundStyle(DSColor.textTertiary)
            }
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.dropdownChipHeight)
            .background(DSColor.surface, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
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
