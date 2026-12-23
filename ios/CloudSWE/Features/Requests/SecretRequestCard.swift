import SwiftUI
import UIKit

/// The docked card of one network-secret request. It shows plainly which hosts the agent wants the key sent to, since
/// an injected agent could name a hostile one. The person enters the key, or only allows the hosts when the environment
/// already holds it.
struct SecretRequestCard: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let request: SecretRequest
    let model: RequestsModel

    @FocusState private var isTyping: Bool

    private var value: String { model.secretValue(for: request) }
    private var submission: RequestSubmission { model.submission(for: request.id) }
    private var isSaved: Bool { request.saved == true }

    var body: some View {
        RequestCard(
            kicker: "Secret request",
            kickerSystemImage: "key",
            title: request.name,
            isTitleMonospaced: true,
            subtitle: request.reason
        ) {
            BoundedCardScrollView(maxHeight: dynamicTypeSize.isAccessibilitySize ? 220 : 360) {
                VStack(alignment: .leading, spacing: DSSpacing.md) {
                    if !isSaved { valueField }
                    hosts

                    Text("Decline if you don't know this site.")
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)

                    RequestCardStatus(submission: submission, isWaiting: model.isWaitingForConnection(request.id))
                }
            }
        } footer: {
            RequestCardFooter(
                title: isSaved ? "Allow" : "Save key", submission: submission,
                isDisabled: !isSaved && EnvironmentRules.secretValueProblem(value) != nil
            ) {
                isTyping = false
                model.saveSecret(request)
            } onDecline: {
                isTyping = false
                model.declineSecret(request)
            } extra: {}
        }
        .accessibilityElement(children: .contain)
        .preference(key: DockTypingKey.self, value: isTyping)
    }

    private var valueField: some View {
        let isSending = submission.isSending
        let problem = value.isEmpty ? nil : EnvironmentRules.secretValueProblem(value)
        let isHighlighted = isTyping || !value.isEmpty
        let border = problem != nil ? DSColor.statusError : isHighlighted ? DSColor.accent : DSColor.borderSubtle
        let shape = RoundedRectangle(cornerRadius: DSRadius.control, style: .continuous)

        return VStack(alignment: .leading, spacing: DSSpacing.xs) {
            HStack(spacing: DSSpacing.sm) {
                SecureField(
                    "", text: Binding { value } set: { model.setSecretValue($0, for: request) },
                    prompt: Text("Paste or type the key").foregroundStyle(DSColor.textPlaceholder)
                )
                .font(DSType.body)
                .foregroundStyle(DSColor.textPrimary)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .focused($isTyping)
                .accessibilityLabel("Secret value for \(request.name)")

                Button {
                    if let pasted = UIPasteboard.general.string { model.setSecretValue(pasted, for: request) }
                } label: {
                    Text("Paste")
                        .font(DSType.detailStrong)
                        .foregroundStyle(DSColor.accentText)
                        .padding(.horizontal, DSSpacing.sm)
                        .frame(minWidth: DSSize.minTapTarget, minHeight: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
                .buttonStyle(DSPressButtonStyle())
                .opacity(isSending ? 0.45 : 1)
                .accessibilityLabel("Paste secret value")
            }
            .disabled(isSending)
            .padding(.leading, DSSpacing.md)
            .padding(.trailing, DSSpacing.sm)
            .frame(minHeight: DSSize.fieldHeight)
            .background(DSColor.surfaceSubtle, in: shape)
            .overlay { shape.strokeBorder(border, lineWidth: isHighlighted ? 1.5 : DSSize.hairline) }

            if let problem {
                Text(problem)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private var hosts: some View {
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
}
