import SwiftUI

/// The row of choices on New chat: the repository (opens the repository picker), its branch, and the environment.
/// Without a repository there is no branch to choose.
struct NewChatChips: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @Bindable var model: NewChatModel
    let onRepo: () -> Void
    let onBranch: () -> Void

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: DSSpacing.xs) { chips }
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
            title: model.repo?.title ?? "No repository", systemImage: "folder", action: onRepo
        )
        .accessibilityLabel("Repository, \(model.repo?.name ?? "none")")

        if model.repo != nil {
            DSDropdownChip(
                title: model.branch ?? "Default branch", systemImage: "arrow.triangle.branch",
                isMonospaced: model.branch != nil, showsChevron: false, action: onBranch
            )
            .accessibilityLabel("Branch, \(model.branch ?? "default")")
        }

        environmentMenu
    }

    private var environmentMenu: some View {
        Menu {
            if let names = model.environments.names {
                Picker("Environment", selection: $model.environment) {
                    Text("No environment").tag(String?.none)
                    ForEach(names, id: \.self) { name in
                        Text(name).tag(String?.some(name))
                    }
                }
                .pickerStyle(.inline)
            } else if let error = model.environments.environments.error {
                Section(error.sentence) {
                    Button("Try again", systemImage: "arrow.clockwise") {
                        Task { await model.environments.environments.refresh() }
                    }
                }
            } else {
                Button("Loading environments…") {}
                    .disabled(true)
            }
        } label: {
            DSDropdownChip(
                title: model.environment ?? "No environment", systemImage: "square.2.layers.3d", showsChevron: false)
        }
        .accessibilityLabel("Environment, \(model.environment ?? "none")")
    }
}
