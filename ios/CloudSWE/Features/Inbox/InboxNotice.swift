import SwiftUI

/// The centered notice the Inbox shows when it has nothing to list or can't load: a 64pt tinted circle, a title and,
/// only when there is something the person can't see, the server's message and a button. It is `DSEmptyStateView`
/// with an optional message: the owner's no-explainer rule leaves most states with a title alone.
struct InboxNotice: View {
    let systemImage: String?
    let title: String
    let message: String?
    let actionTitle: String?
    let action: (() -> Void)?

    init(
        systemImage: String? = nil,
        title: String,
        message: String? = nil,
        actionTitle: String? = nil,
        action: (() -> Void)? = nil
    ) {
        self.systemImage = systemImage
        self.title = title
        self.message = message
        self.actionTitle = actionTitle
        self.action = action
    }

    var body: some View {
        VStack(spacing: DSSpacing.xs) {
            ZStack {
                Circle()
                    .fill(DSColor.surfaceControl)
                    .frame(width: 64, height: 64)

                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 26, weight: .medium))
                        .foregroundStyle(DSColor.textSecondary)
                        .accessibilityHidden(true)
                }
            }
            .padding(.bottom, DSSpacing.ms)

            Text(title)
                .font(DSType.emptyTitle)
                .foregroundStyle(DSColor.textPrimary)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)

            if let message {
                Text(message)
                    .font(DSType.subheadline)
                    .foregroundStyle(DSColor.textSecondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 280)
            }

            if let actionTitle, let action {
                DSPrimaryButton(actionTitle, style: .accent, size: .regular, action: action)
                    .padding(.top, DSSpacing.lg)
            }
        }
        .padding(.horizontal, DSSpacing.xxl)
    }
}
