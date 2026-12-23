import SwiftUI
import UIKit

/// One provider's API key: whether the server has one, a secure field that replaces it, and its removal. Only a key the
/// person saved can be removed: deleting while the server's own key is in use would turn that key off for the server
/// too. The field is cleared as soon as the call returns; nothing on this screen keeps the key.
struct APIKeyScreen: View {
    let provider: ModelProvider
    let store: ModelKeyStore

    /// A key saved as the screen appears, for the gallery's saving and failed states.
    var savesAtOnce: String?

    @Environment(Navigator.self) private var navigator
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var draft = ""
    @State private var isReplacing = false
    @State private var isWorking = false
    @State private var isConfirmingRemove = false
    @State private var failure: String?
    @FocusState private var isFieldFocused: Bool

    var body: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "\(provider.displayName) key", showsGrabber: false) {
                DSGlassCircleButton(icon: .back) { navigator.back() }
            } trailing: {}
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.xs)
            .dynamicTypeSize(.xSmall ... .accessibility2)

            ScrollView {
                content
                    .padding(.bottom, DSSpacing.xxl)
            }
            .scrollBounceBehavior(.basedOnSize)

            bottomBar
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            await store[provider].refresh()
            if let savesAtOnce {
                draft = savesAtOnce
                await save()
            }
        }
        .confirmationDialog(
            "Remove your key?", isPresented: $isConfirmingRemove, titleVisibility: .visible
        ) {
            Button("Remove key", role: .destructive) { Task { await run { try await store.delete(provider) } } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("\(provider.displayName) models won't run until you add another key.")
        }
    }

    // MARK: State

    /// A key this person saved, which is the only one there is to remove.
    private var hasSavedKey: Bool {
        let status = store[provider].value
        return status?.configured == true && status?.source.known == .client && !isReplacing
    }

    /// The draft without the spaces or line break a paste can bring.
    private var key: String {
        draft.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// The key states the field can't show by itself: the server's own key is in use, or none is.
    static func sourceLine(_ source: ModelCredentialSource?) -> String? {
        switch source {
        case .server: "Using the server's key."
        case .disabled: "Your key was removed, so these models won't run until you add one."
        case .client, .noKey, nil: nil
        }
    }

    // MARK: Content

    private var content: some View {
        VStack(alignment: .leading, spacing: DSSpacing.xxxl) {
            heading
            keySection
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xxxl)
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            Image(systemName: "key")
                .font(.system(size: 22, weight: .regular))
                .foregroundStyle(DSColor.accent)
                .frame(width: 44, height: 44)
                .background(
                    DSColor.accentSoft, in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                )
                .accessibilityHidden(true)

            Text("Add your\n\(provider.displayName) key")
                .dsScreenTitleStyle()
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("Add your \(provider.displayName) key")
        }
    }

    private var keySection: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            Text("API KEY")
                .dsSectionHeaderStyle()
            field
            linkRow
            if let failure {
                DSBannerCard(title: failure, style: .error(systemImage: "exclamationmark.triangle"))
            }
            if let sourceLine = Self.sourceLine(store[provider].value?.source.known) {
                Text(sourceLine)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .accessibilityLabel("Key status: \(sourceLine)")
            }
        }
    }

    @ViewBuilder private var field: some View {
        switch store[provider].state {
        case .loading:
            ProgressView()
                .tint(DSColor.accent)
                .frame(maxWidth: .infinity, minHeight: DSSize.buttonLarge)
                .accessibilityLabel("Checking for a key")

        case .failed(let error):
            VStack(alignment: .leading, spacing: DSSpacing.md) {
                DSBannerCard(title: error.sentence, style: .error(systemImage: "exclamationmark.triangle"))
                DSSecondaryButton(title: "Try again", style: .outlined) {
                    Task { await store[provider].refresh() }
                }
            }

        case .loaded:
            keyField
        }
    }

    private var keyField: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    keyText
                    pasteButton
                        .frame(maxWidth: .infinity, alignment: .trailing)
                }
                .padding(DSSpacing.lg)
            } else {
                HStack(spacing: DSSpacing.sm) {
                    keyText
                    Spacer(minLength: 0)
                    pasteButton
                }
                .padding(.leading, DSSpacing.lg)
                .padding(.trailing, DSSpacing.sm)
            }
        }
        .frame(minHeight: DSSize.buttonLarge)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                .strokeBorder(DSColor.accent, lineWidth: 1.5)
        }
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.block + 4, style: .continuous)
                .strokeBorder(DSColor.accentRing, lineWidth: 4)
                .padding(-DSSpacing.xs)
        }
    }

    @ViewBuilder private var keyText: some View {
        if hasSavedKey {
            // The server never returns any part of a key, so this is only dots.
            Text("••••••••••••••••")
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .accessibilityLabel("A key is saved")
        } else {
            SecureField("", text: $draft, prompt: Text("Your key").foregroundStyle(DSColor.textPlaceholder))
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .textContentType(.password)
                .submitLabel(.done)
                .focused($isFieldFocused)
                .disabled(isWorking)
                .onSubmit { Task { await save() } }
                .accessibilityLabel("API key")
        }
    }

    private var pasteButton: some View {
        DSSecondaryButton(title: hasSavedKey ? "Replace" : "Paste", style: .filled) {
            if hasSavedKey {
                isReplacing = true
                draft = ""
            } else if let pasted = UIPasteboard.general.string {
                draft = pasted
            }
            isFieldFocused = true
        }
        .disabled(isWorking)
    }

    private var linkRow: some View {
        Link(destination: provider.keyPage) {
            HStack(spacing: DSSpacing.sm) {
                Text("Get a key at \(provider.keyPage.host() ?? "")")
                    .font(DSType.detail)

                Image(systemName: "arrow.up.right")
                    .font(.system(size: 14, weight: .semibold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(DSColor.link)
            .frame(minHeight: DSSize.minTapTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Get a key at \(provider.keyPage.host() ?? "")")
    }

    // MARK: Bottom

    @ViewBuilder private var bottomBar: some View {
        if case .loaded = store[provider].state {
            VStack(spacing: DSSpacing.xs) {
                if hasSavedKey {
                    DSPrimaryButton(
                        title: "Done", size: .large, fullWidth: true, isLoading: isWorking
                    ) { navigator.back() }
                    textButton("Remove key", color: DSColor.statusError) { isConfirmingRemove = true }
                } else {
                    DSPrimaryButton(
                        title: "Save key", size: .large, fullWidth: true, isLoading: isWorking, isDisabled: key.isEmpty
                    ) {
                        Task { await save() }
                    }
                    textButton(isReplacing ? "Cancel" : "Not now", color: DSColor.textSecondary) {
                        if isReplacing {
                            isReplacing = false
                            draft = ""
                            failure = nil
                        } else {
                            navigator.back()
                        }
                    }
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.md)
            .background(DSColor.background)
        }
    }

    private func textButton(_ title: String, color: Color, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text(title)
                .font(DSType.detailStrong)
                .foregroundStyle(color)
                .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isWorking)
    }

    // MARK: Actions

    private func save() async {
        guard !isWorking, !key.isEmpty else { return }
        await run {
            try await store.set(key, for: provider)
            isReplacing = false
        }
        draft = ""
    }

    private func run(_ change: () async throws -> Void) async {
        isWorking = true
        failure = nil
        do {
            try await change()
        } catch is CancellationError {
        } catch {
            failure = ServiceError(thrown: error).sentence
        }
        isWorking = false
    }
}

private extension ModelProvider {
    /// Where the provider hands out API keys.
    var keyPage: URL {
        switch self {
        case .anthropic: URL(string: "https://platform.claude.com/settings/keys")!
        case .google: URL(string: "https://aistudio.google.com/apikey")!
        case .openai: URL(string: "https://platform.openai.com/api-keys")!
        }
    }
}
