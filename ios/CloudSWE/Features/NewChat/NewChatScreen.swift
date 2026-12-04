import SwiftUI

/// 07 New chat, and 07c without a model key: the repository, branch and environment chips over the composer, which
/// holds the first message and the model chip. It is a sheet's content; sending creates the chat and opens it.
struct NewChatScreen: View {
    private static let sheetHeight: CGFloat = 420

    @Bindable var model: NewChatModel

    @Environment(Navigator.self) private var navigator
    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @DefaultModelChoice private var modelChoice

    /// The sheets stacked on this one. The composer's model chip asks its navigator for the picker; giving it this one
    /// opens the picker over New chat, where the shared navigator would replace New chat with it.
    @State private var stacked = Navigator()
    @State private var isNamingBranch = false
    @State private var branchText = ""
    @State private var branchProblem: String?

    var body: some View {
        @Bindable var stacked = stacked
        VStack(spacing: 0) {
            DSSheetHeader(title: "New chat", showsGrabber: false) {
                DSGlassCircleButton(.close, appearance: .subtle) { dismiss() }
            } trailing: {
                SheetHeaderBalance()
            }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.xl)

            ScrollView {
                VStack(alignment: .leading, spacing: DSSpacing.lg) {
                    NewChatChips(model: model, onRepo: { stacked.present(.repoPicker) }, onBranch: nameBranch)
                        .disabled(model.starting != nil)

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
                    if let starting = model.starting {
                        StartingNotice(text: starting.text, isWaiting: model.isWaitingForAnswer)
                            .padding(.horizontal, DSSpacing.screenMargin)
                    }
                    // At accessibility sizes a docked composer fills the sheet and covers all of the above.
                    if dynamicTypeSize.isAccessibilitySize { composer }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.top, DSSpacing.md)
            }
            .scrollBounceBehavior(.basedOnSize)
            .safeAreaInset(edge: .bottom, spacing: DSSpacing.sm) {
                if !dynamicTypeSize.isAccessibilitySize { composer }
            }
        }
        .presentationDetents(dynamicTypeSize.isAccessibilitySize ? [.large] : [.height(Self.sheetHeight), .large])
        .presentationDragIndicator(.visible)
        // The board draws this sheet almost solid; the system's glass turns it grey over the dimmed list.
        .presentationBackground(DSColor.surfaceElevated)
        .sheet(item: $stacked.sheet) { route in
            switch route {
            case .modelPicker: DefaultModelPickerSheet()
            case .repoPicker: RepoPickerSheet(sessions: model.sessions, selection: $model.repo)
            case .newChat, .sessionPanel, .todos, .compare: EmptyView()
            }
        }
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

    private var composer: some View {
        ComposerView(
            model: model.composer, context: .newChat, modelName: modelChoice.id.displayName,
            modelEffort: modelChoice.effort?.displayName, placeholder: "Describe a task…"
        )
        .environment(stacked)
        .disabled(model.starting != nil)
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

    /// The API key screen is pushed on the tab, so the sheet closes first. The draft and the choices are kept.
    private func addKey() {
        dismiss()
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

/// The message on its way, in place of the emptied composer's text.
private struct StartingNotice: View {
    let text: String
    let isWaiting: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            HStack(spacing: DSSpacing.sm) {
                ProgressView()
                Text("Starting chat…")
                    .font(DSType.subheadlineMedium)
                    .foregroundStyle(DSColor.textSecondary)
            }
            if isWaiting {
                Text("No answer from the server. Trying again.")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusNeedsYouText)
            }
            Text(text)
                .font(DSType.leadBody)
                .foregroundStyle(DSColor.textPrimary)
        }
        .accessibilityElement(children: .combine)
    }
}
