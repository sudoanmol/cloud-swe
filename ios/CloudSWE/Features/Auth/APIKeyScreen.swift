import SwiftUI
import UIKit

/// API key: whether the server has a model key and where it comes from, a secure field that replaces it, and
/// removal with a confirmation. Only a key the person saved can be removed: when the server's own key is in use, the
/// screen says so and offers none, because deleting would turn that key off for the server too. The key goes to the
/// server and is cleared from the field as soon as the call returns; nothing on this screen keeps it.
struct APIKeyScreen: View {
    let store: ModelKeyStore

    /// The first-run flow, whose header counts steps. Opened from Settings, a new chat or a chat, it does not.
    private let isOnboarding: Bool

    /// Saves the draft as the screen appears, for the gallery's saving and failed states.
    private let startsSaving: Bool

    @Environment(Navigator.self) private var navigator
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    private enum Activity {
        case idle
        case saving
        case confirmingRemove
        case removing
    }

    @State private var draft: String
    @State private var isReplacing = false
    @State private var activity: Activity = .idle
    @State private var failure: String?
    @State private var started = false
    @FocusState private var isFieldFocused: Bool

    private static let keyConsole = URL(string: "https://console.anthropic.com/settings/keys")!

    init(store: ModelKeyStore, isOnboarding: Bool = false, draft: String = "", startsSaving: Bool = false) {
        self.store = store
        self.isOnboarding = isOnboarding
        self.startsSaving = startsSaving
        _draft = State(initialValue: draft)
    }

    var body: some View {
        VStack(spacing: 0) {
            header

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
            await store.refresh()
            guard startsSaving, !started else { return }
            started = true
            await save()
        }
        .onChange(of: status?.source.known) { _, source in
            if source != .client { isReplacing = false }
        }
        .confirmationDialog(
            "Remove your key?",
            isPresented: Binding(
                get: { activity == .confirmingRemove },
                set: { if !$0 && activity == .confirmingRemove { activity = .idle } }
            ),
            titleVisibility: .visible
        ) {
            Button("Remove key", role: .destructive) { Task { await remove() } }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("New chats won't run until you add another key.")
        }
    }

    // MARK: State

    private var status: ModelCredentialStatus? { store.status.value }
    private var isSaving: Bool { activity == .saving }
    private var isRemoving: Bool { activity == .removing }

    /// A key this person saved, which is the only one there is to remove.
    private var hasSavedKey: Bool {
        status?.configured == true && status?.source.known == .client && !isReplacing
    }

    private var sourceLine: String? {
        AuthCopy.keySource(status?.source.known)
    }

    // MARK: Header

    private var header: some View {
        HStack(spacing: 0) {
            DSGlassCircleButton(.back) { navigator.back() }

            Spacer(minLength: DSSpacing.sm)

            Text(isOnboarding ? "Step 2 of 2" : "Anthropic key")
                .font(isOnboarding ? DSType.detail : DSType.bodyStrong)
                .foregroundStyle(isOnboarding ? DSColor.textSecondary : DSColor.textPrimary)
                .lineLimit(1)
                .accessibilityAddTraits(.isHeader)

            Spacer(minLength: DSSpacing.sm)

            Color.clear
                .frame(width: DSSize.circleButton, height: DSSize.circleButton)
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xs)
        .dynamicTypeSize(.xSmall ... .accessibility2)
    }

    // MARK: Content

    private var content: some View {
        VStack(alignment: .leading, spacing: 0) {
            heading
            keySection
                .padding(.top, DSSpacing.xxxl)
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

            Text("Add your\nAnthropic key")
                .dsScreenTitleStyle()
                .fixedSize(horizontal: false, vertical: true)
                .accessibilityLabel("Add your Anthropic key")
        }
    }

    private var keySection: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            Text("API KEY")
                .dsSectionHeaderStyle()

            field

            linkRow

            if let failure {
                DSBannerCard(failure, style: .error(systemImage: "exclamationmark.triangle"))
            }

            if let sourceLine {
                Text(sourceLine)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .accessibilityLabel("Key status: \(sourceLine)")
            }
        }
    }

    @ViewBuilder private var field: some View {
        switch store.status {
        case .loading:
            ProgressView()
                .tint(DSColor.accent)
                .frame(maxWidth: .infinity, minHeight: DSSize.buttonLarge)
                .accessibilityLabel("Checking for a key")

        case .failed(let error):
            VStack(alignment: .leading, spacing: DSSpacing.md) {
                DSBannerCard(
                    AuthCopy.serviceFailure(error), style: .error(systemImage: "exclamationmark.triangle")
                )

                DSSecondaryButton("Try again", style: .outlined) {
                    Task { await store.refresh() }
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
            Text(APIKeyInput.storedMask)
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(1)
                .minimumScaleFactor(0.6)
                .accessibilityLabel("A key is saved")
        } else {
            SecureField(
                "",
                text: $draft,
                prompt: Text("Your key").foregroundStyle(DSColor.textPlaceholder)
            )
            .font(DSType.body)
            .foregroundStyle(DSColor.textPrimary)
            .textInputAutocapitalization(.never)
            .autocorrectionDisabled()
            .textContentType(.password)
            .submitLabel(.done)
            .focused($isFieldFocused)
            .disabled(isSaving)
            .onSubmit { Task { await save() } }
            .accessibilityLabel("API key")
        }
    }

    private var pasteButton: some View {
        DSSecondaryButton(hasSavedKey ? "Replace" : "Paste", style: .filled) {
            if hasSavedKey {
                isReplacing = true
                draft = ""
            } else if let pasted = UIPasteboard.general.string {
                draft = pasted
            }
            isFieldFocused = true
        }
        .disabled(isSaving)
    }

    private var linkRow: some View {
        Link(destination: Self.keyConsole) {
            HStack(spacing: DSSpacing.sm) {
                Text("Get a key at console.anthropic.com")
                    .font(DSType.detail)

                Image(systemName: "arrow.up.right")
                    .font(.system(size: 14, weight: .semibold))
                    .accessibilityHidden(true)
            }
            .foregroundStyle(DSColor.link)
            .frame(minHeight: DSSize.minTapTarget, alignment: .leading)
            .contentShape(Rectangle())
        }
        .accessibilityLabel("Get a key at console.anthropic.com")
    }

    // MARK: Bottom

    @ViewBuilder private var bottomBar: some View {
        switch store.status {
        case .loading, .failed:
            EmptyView()

        case .loaded where hasSavedKey:
            VStack(spacing: DSSpacing.xs) {
                DSPrimaryButton(
                    "Done",
                    style: .accent,
                    size: .large,
                    fullWidth: true,
                    isLoading: isRemoving,
                    isDisabled: isRemoving
                ) {
                    navigator.back()
                }

                AuthTextButton("Remove key", color: DSColor.statusError) {
                    if activity == .idle { activity = .confirmingRemove }
                }
                .disabled(isRemoving)
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.md)
            .background(DSColor.background)

        case .loaded:
            VStack(spacing: DSSpacing.xs) {
                DSPrimaryButton(
                    "Save key",
                    style: .accent,
                    size: .large,
                    fullWidth: true,
                    isLoading: isSaving,
                    isDisabled: !APIKeyInput.isUsable(draft)
                ) {
                    Task { await save() }
                }

                AuthTextButton(
                    isReplacing ? "Cancel" : (isOnboarding ? "I'll add it later" : "Not now"), color: DSColor.textSecondary
                ) {
                    if isReplacing {
                        isReplacing = false
                        draft = ""
                        failure = nil
                    } else {
                        navigator.back()
                    }
                }
                .disabled(isSaving)
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.md)
            .background(DSColor.background)
        }
    }

    // MARK: Actions

    private func save() async {
        guard activity == .idle, APIKeyInput.isUsable(draft) else { return }
        let key = APIKeyInput.normalized(draft)
        activity = .saving
        failure = nil
        do {
            try await store.set(key)
            isReplacing = false
        } catch is CancellationError {
        } catch {
            failure = AuthCopy.serviceFailure(error)
        }
        draft = ""
        activity = .idle
    }

    private func remove() async {
        guard activity == .idle || activity == .confirmingRemove else { return }
        activity = .removing
        failure = nil
        do {
            try await store.delete()
        } catch is CancellationError {
        } catch {
            failure = AuthCopy.serviceFailure(error)
        }
        activity = .idle
    }
}

/// A plain text action at the 44-point minimum height: the space around the words is the tap target, so the
/// compact look keeps a full-size control.
private struct AuthTextButton: View {
    let title: String
    let color: Color
    let action: () -> Void

    init(_ title: String, color: Color, action: @escaping () -> Void) {
        self.title = title
        self.color = color
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            Text(title)
                .font(DSType.detailStrong)
                .foregroundStyle(color)
                .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
    }
}
