import SwiftUI

/// 07 New chat, and 07c without a model key: the repository, branch and environment chips over the composer, which
/// holds the first message and the model chip. It is a sheet's content; sending creates the chat and opens it.
struct NewChatScreen: View {
    @Bindable var model: NewChatModel

    @Environment(Navigator.self) private var navigator
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @DefaultModelChoice private var modelChoice

    @State private var isNamingBranch = false
    @State private var branchText = ""
    @State private var branchProblem: String?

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
                    if model.modelKey.needsKey {
                        MissingKeyBanner(action: addKey)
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
        // The board draws this sheet almost solid; the system's glass turns it grey over the dimmed list.
        .presentationBackground(DSColor.surfaceElevated)
        .alert("Branch", isPresented: $isNamingBranch) {
            TextField("Branch name", text: $branchText)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
            Button("Use branch", action: useBranch)
            Button("Default branch") { model.branch = nil }
            Button("Cancel", role: .cancel) {}
        }
        .task { await model.modelKey.refresh() }
        .task { await model.environments.environments.refresh() }
        .onAppear { model.onStarted = { navigator.show(chat: $0) } }
        .onDisappear { model.onStarted = nil }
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
            model: model.composer, context: .newChat, modelName: modelChoice.id.displayName,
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
        navigator.open(.apiKey)
    }
}

/// 07c's banner: a chat can't start without a model key, and the whole banner is the way to add one.
private struct MissingKeyBanner: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let action: () -> Void

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DSSpacing.sm))
            : AnyLayout(HStackLayout(spacing: DSSpacing.ms))
        Button(action: action) {
            layout {
                Image(systemName: "key")
                    .font(DSType.rowTitle)
                    .accessibilityHidden(true)
                Text("Add your Anthropic API key to start a chat")
                    .font(DSType.captionMedium)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
                Text("Add key")
                    .font(DSType.captionSemibold)
            }
            .foregroundStyle(DSColor.statusNeedsYouText)
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.ms)
            .frame(minHeight: DSSize.minTapTarget)
            .background(DSColor.statusNeedsYouSoft, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous))
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle(pressedScale: 0.98))
    }
}
