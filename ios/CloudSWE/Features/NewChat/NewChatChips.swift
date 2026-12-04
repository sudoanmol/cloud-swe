import SwiftUI

/// The row of choices on 07: the repository (opens 08), its branch, and the environment. Without a repository there is
/// no branch to choose.
struct NewChatChips: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @Bindable var model: NewChatModel
    let onRepo: () -> Void
    let onBranch: () -> Void

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: DSSpacing.xxs) { chips }
                .padding(.horizontal, DSSpacing.screenMargin)
        } else {
            ScrollView(.horizontal) {
                HStack(spacing: DSSpacing.sm) { chips }
                    .padding(.horizontal, DSSpacing.screenMargin)
            }
            .scrollIndicators(.hidden)
            .scrollBounceBehavior(.basedOnSize, axes: .horizontal)
        }
    }

    @ViewBuilder private var chips: some View {
        DSDropdownChip(
            model.repo?.title ?? "No repository", systemImage: "folder", action: onRepo
        )
        .accessibilityLabel("Repository, \(model.repo?.name ?? "none")")

        if model.repo != nil {
            DSDropdownChip(
                model.branch ?? "Default branch", systemImage: "arrow.triangle.branch",
                isMonospaced: model.branch != nil, showsChevron: false, action: onBranch
            )
            .accessibilityLabel("Branch, \(model.branch ?? "default")")
        }

        environmentMenu
    }

    private var environmentMenu: some View {
        Menu {
            switch model.environments.environments.state {
            case .loading:
                Button("Loading environments…") {}
                    .disabled(true)
            case .failed(let error):
                Section(ComposerModel.message(for: error)) {
                    Button("Try again", systemImage: "arrow.clockwise") {
                        Task { await model.environments.environments.refresh() }
                    }
                }
            case .loaded(let rows):
                Picker("Environment", selection: $model.environment) {
                    Text("No environment").tag(String?.none)
                    ForEach(rows) { row in
                        Text(row.name).tag(String?.some(row.name))
                    }
                }
                .pickerStyle(.inline)
            }
        } label: {
            MenuChipLabel(
                title: model.environment ?? "No environment", systemImage: "square.2.layers.3d",
                isMonospaced: model.environment != nil)
        }
        .accessibilityLabel("Environment, \(model.environment ?? "none")")
    }
}

/// `DSDropdownChip` without the button, for a `Menu`'s label.
private struct MenuChipLabel: View {
    let title: String
    let systemImage: String
    let isMonospaced: Bool

    var body: some View {
        HStack(spacing: DSSpacing.xs) {
            Image(systemName: systemImage)
                .font(.system(size: 13, weight: .semibold))
                .accessibilityHidden(true)
            Text(title)
                .font(isMonospaced ? DSType.monoCode : DSType.captionSemibold)
                .lineLimit(1)
        }
        .foregroundStyle(DSColor.textPrimary)
        .padding(.horizontal, DSSpacing.md)
        .padding(.vertical, DSSpacing.xs)
        .frame(minHeight: DSSize.dropdownChipHeight)
        .background(DSColor.surfaceControl, in: Capsule())
        .frame(minHeight: DSSize.minTapTarget)
        .contentShape(Rectangle())
    }
}
