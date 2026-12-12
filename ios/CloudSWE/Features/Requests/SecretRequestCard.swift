import SwiftUI
import UIKit

/// Docked network-secret request card (`11 Secret request`), built on `DSDockedRequestCard`.
/// Shows the requested hosts plainly so the person can review, remove, or add hosts before saving.
/// The secret value is typed into a `SecureField`, sent straight to `answerSecretRequest`, never persisted,
/// and wiped on completion or dismissal.
struct SecretRequestCard: View {
    private enum Field: Hashable {
        case secretValue
        case newHost
    }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let request: SecretRequest
    let model: RequestsModel

    @FocusState private var focusedField: Field?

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
                    secretValueField(draft: draft, isSending: isSending)
                    hostsSection(draft: draft, isSending: isSending)

                    Text(
                        "The value never enters the sandbox. The agent sees a placeholder, and the real value is swapped in only on requests to these hosts."
                    )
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
        .preference(key: DockTypingKey.self, value: focusedField != nil)
    }

    // MARK: - Secret Value

    private func secretValueField(draft: SecretDraft, isSending: Bool) -> some View {
        let valueBinding = Binding<String>(
            get: { model.secretDraft(for: request).value },
            set: { newValue in
                model.updateSecretDraft(for: request) { $0.value = newValue }
            }
        )
        let valueProblem = draft.value.isEmpty ? nil : RequestHostRules.secretValueProblem(draft.value)
        let isHighlighted = focusedField == .secretValue || !draft.value.isEmpty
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
                    prompt: Text("Paste or type secret").foregroundStyle(DSColor.textPlaceholder)
                )
                    .font(DSType.body)
                    .foregroundStyle(DSColor.textPrimary)
                    .textInputAutocapitalization(.never)
                    .autocorrectionDisabled()
                    .focused($focusedField, equals: .secretValue)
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

    private func hostsSection(draft: SecretDraft, isSending: Bool) -> some View {
        let hostProblem = draft.hostInputError ?? RequestHostRules.hostsProblem(draft.hosts)
        let showsHeader = request.header != EnvironmentLimits.defaultHeader

        return VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                Text("Only sent to")
                    .dsSectionHeaderStyle()

                if showsHeader {
                    Spacer(minLength: DSSpacing.sm)
                    Text("Header: \(request.header)")
                        .font(DSType.codeSmall)
                        .foregroundStyle(DSColor.textSecondary)
                        .lineLimit(1)
                }
            }

            WrappingFlowLayout(horizontalSpacing: DSSpacing.sm, verticalSpacing: DSSpacing.xs) {
                ForEach(draft.hosts, id: \.self) { host in
                    hostChip(host, isSending: isSending)
                }

                if !draft.isAddingHost && draft.hosts.count < EnvironmentLimits.hosts {
                    addHostButton(isSending: isSending)
                }
            }

            if draft.isAddingHost {
                addHostField(draft: draft, isSending: isSending)
            }

            if let hostProblem {
                Text(hostProblem)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func hostChip(_ host: String, isSending: Bool) -> some View {
        let isInvalid = RequestHostRules.singleHostProblem(host) != nil

        return Button {
            withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                model.updateSecretDraft(for: request) { $0.removeHost(host) }
            }
        } label: {
            HStack(spacing: DSSpacing.sm) {
                Text(host)
                    .font(DSType.codeSmall)
                    .foregroundStyle(isInvalid ? DSColor.statusError : DSColor.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)

                Image(systemName: "xmark")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundStyle(isInvalid ? DSColor.statusError : DSColor.textSecondary)
                    .accessibilityHidden(true)
            }
            .padding(.leading, DSSpacing.md)
            .padding(.trailing, DSSpacing.sm)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.controlCompact)
            .background(
                isInvalid ? DSColor.statusErrorSoft : DSColor.surfaceSubtle,
                in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
            )
            .overlay {
                if isInvalid {
                    RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                        .strokeBorder(DSColor.statusError, lineWidth: DSSize.hairline)
                }
            }
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isSending)
        .opacity(isSending ? 0.5 : 1)
        .accessibilityLabel("Remove \(host)")
    }

    private func addHostButton(isSending: Bool) -> some View {
        Button {
            withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                model.updateSecretDraft(for: request) {
                    $0.isAddingHost = true
                    $0.hostInputError = nil
                }
            }
            focusedField = .newHost
        } label: {
            HStack(spacing: DSSpacing.sm) {
                Image(systemName: "plus")
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(DSColor.textSecondary)
                    .accessibilityHidden(true)

                Text("Add host")
                    .font(DSType.footnoteStrong)
                    .foregroundStyle(DSColor.textSecondary)
            }
            .padding(.horizontal, DSSpacing.md)
            .frame(minHeight: DSSize.controlCompact)
            .overlay {
                Capsule()
                    .strokeBorder(DSColor.borderSubtle, style: StrokeStyle(lineWidth: 1, dash: [4, 3]))
            }
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isSending)
        .opacity(isSending ? 0.45 : 1)
    }

    private func addHostField(draft: SecretDraft, isSending: Bool) -> some View {
        let hostBinding = Binding<String>(
            get: { model.secretDraft(for: request).newHostText },
            set: { newValue in
                model.updateSecretDraft(for: request) {
                    $0.newHostText = newValue
                    $0.hostInputError = nil
                }
            }
        )
        let hasText = !draft.newHostText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

        return HStack(spacing: DSSpacing.xs) {
            TextField(
                "",
                text: hostBinding,
                prompt: Text("api.example.com").foregroundStyle(DSColor.textPlaceholder)
            )
                .font(DSType.code)
                .foregroundStyle(DSColor.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .keyboardType(.URL)
                .submitLabel(.done)
                .focused($focusedField, equals: .newHost)
                .onSubmit { commitHost() }
                .disabled(isSending)
                .accessibilityLabel("Host name")

            Button("Add") {
                commitHost()
            }
            .font(DSType.detailStrong)
            .foregroundStyle(DSColor.accentText)
            .frame(minWidth: DSSize.minTapTarget, minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
            .buttonStyle(.plain)
            .disabled(isSending || !hasText)
            .opacity((isSending || !hasText) ? 0.45 : 1)

            Button {
                withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
                    model.updateSecretDraft(for: request) {
                        $0.isAddingHost = false
                        $0.newHostText = ""
                        $0.hostInputError = nil
                    }
                }
                focusedField = nil
            } label: {
                Image(systemName: "xmark")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(DSColor.textSecondary)
                    .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(isSending)
            .accessibilityLabel("Cancel adding host")
        }
        .padding(.leading, DSSpacing.md)
        .padding(.trailing, DSSpacing.xs)
        .frame(minHeight: DSSize.minTapTarget)
        .background(
            DSColor.surfaceSubtle,
            in: RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)
                .strokeBorder(draft.hostInputError != nil ? DSColor.statusError : DSColor.accent, lineWidth: 1.5)
        }
    }

    private func commitHost() {
        withAnimation(DSMotion.adaptive(DSMotion.snappy, reduceMotion: reduceMotion)) {
            var added = false
            model.updateSecretDraft(for: request) { added = $0.commitNewHost() }
            if added {
                focusedField = nil
            }
        }
    }

    // MARK: - Footer

    @ViewBuilder
    private func footer(draft: SecretDraft, submission: RequestSubmission) -> some View {
        let isSending = submission.isSending
        let isSaving = submission == .sending(.save)
        let isDeclining = submission == .sending(.decline)
        let saveDisabled = isSending || !draft.canSave

        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                DSPrimaryButton(
                    "Save secret",
                    style: .accent,
                    size: .regular,
                    fullWidth: true,
                    isLoading: isSaving,
                    isDisabled: saveDisabled
                ) {
                    focusedField = nil
                    model.saveSecret(request)
                }

                declineButton(isSending: isSending, isDeclining: isDeclining)
            }
        } else {
            HStack(spacing: DSSpacing.sm) {
                declineButton(isSending: isSending, isDeclining: isDeclining)
                Spacer(minLength: DSSpacing.sm)
                DSPrimaryButton(
                    "Save secret",
                    style: .accent,
                    size: .regular,
                    isLoading: isSaving,
                    isDisabled: saveDisabled
                ) {
                    focusedField = nil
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
                focusedField = nil
                model.declineSecret(request)
            }
        }
    }
}
