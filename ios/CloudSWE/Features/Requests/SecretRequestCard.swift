import SwiftUI
import UIKit

/// Docked network-secret request card, built on `DSDockedRequestCard`.
/// Shows plainly which hosts the agent wants the key sent to, since an injected agent could name a hostile one. The person
/// enters the key, or only allows the hosts when the environment already holds it.
/// The key is typed into a `SecureField`, sent straight to `answerSecretRequest`, never persisted, and wiped on
/// completion or dismissal.
struct SecretRequestCard: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let request: SecretRequest
    let model: RequestsModel

    @FocusState private var isTyping: Bool

    var body: some View {
        let draft = model.secretDraft(for: request)
        let submission = model.submission(for: request.id)
        let isSending = submission.isSending

        DSDockedRequestCard(
            kicker: "Secret request",
            kickerSystemImage: "key",
            title: request.name,
            isTitleMonospaced: true,
            subtitle: request.reason
        ) {
            BoundedCardScrollView(maxHeight: dynamicTypeSize.isAccessibilitySize ? 220 : 360) {
                VStack(alignment: .leading, spacing: DSSpacing.md) {
                    if !isSaved { secretValueField(draft: draft, isSending: isSending) }
                    hostsSection

                    Text("The agent never sees the key. Decline if you don't know the site.")
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)

                    if model.isWaitingForConnection(request.id) {
                        DSBannerCard("No connection. Sending again…", style: .compact(systemImage: "wifi.slash"))
                    }

                    if let errorMessage = submission.errorMessage {
                        DSBannerCard(errorMessage, style: .error(systemImage: "exclamationmark.triangle"))
                    }
                }
            }
        } footer: {
            footer(draft: draft, submission: submission)
        }
        .accessibilityElement(children: .contain)
        .preference(key: DockTypingKey.self, value: isTyping)
    }

    private var isSaved: Bool { request.saved == true }

    // MARK: - Secret Value

    private func secretValueField(draft: SecretDraft, isSending: Bool) -> some View {
        let valueBinding = Binding<String>(
            get: { model.secretDraft(for: request).value },
            set: { newValue in
                model.updateSecretDraft(for: request) { $0.value = newValue }
            }
        )
        let valueProblem = draft.value.isEmpty ? nil : EnvironmentRules.secretValueProblem(draft.value)
        let isHighlighted = isTyping || !draft.value.isEmpty
        let borderColor: Color =
            if valueProblem != nil {
                DSColor.statusError
            } else if isHighlighted {
                DSColor.accent
            } else {
                DSColor.borderSubtle
            }

        return VStack(alignment: .leading, spacing: DSSpacing.xs) {
            HStack(spacing: DSSpacing.sm) {
                SecureField(
                    "",
                    text: valueBinding,
                    prompt: Text("Paste or type the key").foregroundStyle(DSColor.textPlaceholder)
                )
                    .font(DSType.body)
                    .foregroundStyle(DSColor.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($isTyping)
                    .disabled(isSending)
                    .accessibilityLabel("Secret value for \(request.name)")

                Button {
                    if let pasted = UIPasteboard.general.string {
                        model.updateSecretDraft(for: request) { $0.value = pasted }
                    }
                } label: {
                    Text("Paste")
                        .font(DSType.detailStrong)
                        .foregroundStyle(DSColor.accentText)
                        .padding(.horizontal, DSSpacing.sm)
                        .frame(minWidth: DSSize.minTapTarget, minHeight: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(DSPressButtonStyle())
                .disabled(isSending)
                .opacity(isSending ? 0.45 : 1)
                .accessibilityLabel("Paste secret value")
            }
            .padding(.leading, DSSpacing.md)
            .padding(.trailing, DSSpacing.sm)
            .frame(minHeight: DSSize.fieldHeight)
            .background(
                DSColor.surfaceSubtle,
                in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
            )
            .overlay {
                RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: (isHighlighted || valueProblem != nil) ? 1.5 : DSSize.hairline)
            }

            if let valueProblem {
                Text(valueProblem)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    // MARK: - Hosts

    private var hostsSection: some View {
        VStack(alignment: .leading, spacing: DSSpacing.xs) {
            Text(isSaved ? "Send your saved key to" : "Only sent to")
                .dsSectionHeaderStyle()

            ForEach(request.hosts, id: \.self) { host in
                Text(host)
                    .font(DSType.codeStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private func footer(draft: SecretDraft, submission: RequestSubmission) -> some View {
        let isSending = submission.isSending
        let isSaving = submission == .sending(.save)
        let isDeclining = submission == .sending(.decline)
        let saveTitle = isSaved ? "Allow" : "Save key"
        let saveDisabled = isSending || !(isSaved || draft.canSave)

        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                DSPrimaryButton(
                    saveTitle,
                    style: .accent,
                    size: .regular,
                    fullWidth: true,
                    isLoading: isSaving,
                    isDisabled: saveDisabled
                ) {
                    isTyping = false
                    model.saveSecret(request)
                }

                declineButton(isSending: isSending, isDeclining: isDeclining)
            }
        } else {
            HStack(spacing: DSSpacing.sm) {
                declineButton(isSending: isSending, isDeclining: isDeclining)
                Spacer(minLength: DSSpacing.sm)
                DSPrimaryButton(
                    saveTitle,
                    style: .accent,
                    size: .regular,
                    isLoading: isSaving,
                    isDisabled: saveDisabled
                ) {
                    isTyping = false
                    model.saveSecret(request)
                }
            }
        }
    }

    @ViewBuilder
    private func declineButton(isSending: Bool, isDeclining: Bool) -> some View {
        if isDeclining {
            HStack(spacing: DSSpacing.sm) {
                ProgressView()
                    .tint(DSColor.textSecondary)
                Text("Declining…")
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
            .frame(minHeight: DSSize.minTapTarget)
            .padding(.horizontal, DSSpacing.sm)
        } else {
            DSSecondaryButton("Decline", style: .plain, isDisabled: isSending) {
                isTyping = false
                model.declineSecret(request)
            }
        }
    }
}
