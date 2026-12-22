import SwiftUI

/// New chat, and New chat without a model key: the repository, branch and environment chips over the composer, which
/// holds the first message and the model chip. It is a sheet's content. Sending closes it at once and shows the chat
/// while it starts (`StartingChatHost`); a refusal opens it again with the draft and the reason.
struct NewChatScreen: View {
    @Bindable var model: NewChatModel

    @Environment(Navigator.self) private var navigator
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @DefaultModelChoice private var storedChoice

    @State private var isNamingBranch = false
    @State private var branchText = ""
    @State private var branchProblem: String?

    private var modelChoice: ModelChoice { model.catalogue.offered(storedChoice) }

    var body: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "New chat", showsGrabber: false) {
                DSGlassCircleButton(.close, appearance: .subtle) { dismiss() }
            } trailing: {
                EmptyView()
            }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.xl)

            ScrollView {
                VStack(alignment: .leading, spacing: DSSpacing.lg) {
                    NewChatChips(model: model, onRepo: { navigator.present(.repoPicker) }, onBranch: nameBranch)
                        .disabled(model.inFlight != nil)

                    if let branchProblem {
                        Text(branchProblem)
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.statusError)
                            .padding(.horizontal, DSSpacing.screenMargin)
                    }
                    if model.modelKeys.needsKey(modelChoice.provider) {
                        MissingKeyBanner(provider: modelChoice.provider, action: addKey)
                            .padding(.horizontal, DSSpacing.screenMargin)
                    }
                    // At accessibility sizes a docked composer fills the sheet and covers all of the above.
                    if dynamicTypeSize.isAccessibilitySize { dock }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, DSSpacing.md)
            }
            .scrollBounceBehavior(.basedOnSize)
            .safeAreaInset(edge: .bottom, spacing: DSSpacing.sm) {
                if !dynamicTypeSize.isAccessibilitySize { dock }
            }
        }
        // Large only. At half height the sheet grew to large when the keyboard rose: the composer sat about 170 pt
        // above the keyboard, and a tap on Send during the growth missed the button. Opening at the final size
        // leaves no growth to get wrong.
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        // This sheet is almost solid; the system's glass turns it grey over the dimmed list.
        .presentationBackground(DSColor.surfaceElevated)
        .alert("Branch", isPresented: $isNamingBranch) {
            TextField("Branch name", text: $branchText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Use branch", action: useBranch)
            Button("Default branch") { model.branch = nil }
            Button("Cancel", role: .cancel) {}
        }
        .task { await model.catalogue.refresh() }
        .task { await model.modelKeys.refresh() }
        .task { await model.environments.environments.refresh() }
    }

    /// The composer, under the one thing its spinner can't say: that the server hasn't answered yet.
    private var dock: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            if model.isWaitingForAnswer {
                Text("No answer from the server. Trying again.")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusNeedsYouText)
                    .padding(.horizontal, DSSpacing.screenMargin)
            }
            composer
        }
    }

    private var composer: some View {
        ComposerView(
            model: model.composer, context: .newChat, modelName: model.catalogue.name(of: modelChoice),
            modelEffort: modelChoice.effort?.displayName, placeholder: "Describe a task…"
        )
        .padding(.horizontal, DSSpacing.dockMargin)
        .padding(.bottom, DSSpacing.sm)
    }

    private func nameBranch() {
        branchText = model.branch ?? ""
        branchProblem = nil
        isNamingBranch = true
    }

    private func useBranch() {
        let name = branchText.trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty {
            model.branch = nil
        } else if BranchRules.isValid(name) {
            model.branch = name
        } else {
            branchProblem = "“\(name)” isn't a valid branch name."
        }
    }

    /// The API key screen is pushed on the tab, which closes this sheet. The draft and the choices are kept.
    private func addKey() {
        navigator.open(.apiKey(modelChoice.provider))
    }
}

/// The missing-key banner: a chat can't start without a key for its model's provider, and the whole banner is the way to add one.
private struct MissingKeyBanner: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let provider: ModelProvider
    let action: () -> Void

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DSSpacing.sm))
            : AnyLayout(HStackLayout(spacing: DSSpacing.sm))
        Button(action: action) {
            layout {
                Image(systemName: "key")
                    .font(DSType.body)
                    .accessibilityHidden(true)
                Text("Add your \(provider.displayName) API key to start a chat")
                    .font(DSType.detail)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Add key")
                    .font(DSType.detailStrong)
            }
            .foregroundStyle(DSColor.statusNeedsYouText)
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.minTapTarget)
            .background(DSColor.statusNeedsYouSoft, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(.row))
    }
}
