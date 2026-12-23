import SwiftUI

/// Why a request card's answer hasn't gone through.
struct RequestCardStatus: View {
    let submission: RequestSubmission
    let isWaiting: Bool

    var body: some View {
        if isWaiting {
            DSBannerCard(title: "No connection. Sending again…", style: .compact(systemImage: "wifi.slash"))
        }
        if let message = submission.errorMessage {
            DSBannerCard(title: message, style: .error(systemImage: "exclamationmark.triangle"))
        }
    }
}

/// `Decline`, whatever `extra` the card adds, and its main button. That one goes first and full width at the
/// accessibility text sizes, where a row has no room for them all.
struct RequestCardFooter<Extra: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let submission: RequestSubmission
    let isDisabled: Bool
    let onSubmit: () -> Void
    let onDecline: () -> Void
    @ViewBuilder var extra: Extra

    var body: some View {
        if dynamicTypeSize.isAccessibilitySize {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                submit(fullWidth: true)
                HStack(spacing: DSSpacing.sm) {
                    decline
                    Spacer(minLength: DSSpacing.sm)
                    extra
                }
            }
        } else {
            HStack(spacing: DSSpacing.sm) {
                decline
                extra
                Spacer(minLength: DSSpacing.sm)
                submit(fullWidth: false)
            }
        }
    }

    private func submit(fullWidth: Bool) -> some View {
        DSPrimaryButton(
            title: title, fullWidth: fullWidth, isLoading: submission.isSending && submission != .sending(.decline),
            isDisabled: submission.isSending || isDisabled, action: onSubmit)
    }

    @ViewBuilder private var decline: some View {
        if submission == .sending(.decline) {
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
            DSSecondaryButton(title: "Decline", style: .plain, isDisabled: submission.isSending, action: onDecline)
        }
    }
}

/// The glass card docked over the composer that a question and a secret request share.
struct RequestCard<Content: View, Footer: View>: View {
    struct Pager {
        let currentIndex: Int
        let totalCount: Int
        let onPrevious: (() -> Void)?
        let onNext: (() -> Void)?
    }

    let kicker: String
    let kickerSystemImage: String
    let title: String
    var isTitleMonospaced = false
    var subtitle: String?
    var pager: Pager?
    @ViewBuilder let content: Content
    @ViewBuilder let footer: Footer

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            if let pager, pager.totalCount > 1 {
                // At the largest text sizes the two don't fit on one row, and "1 of 2" would be cut.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DSSpacing.sm) {
                        kickerLabel
                        Spacer(minLength: DSSpacing.sm)
                        controls(pager)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        kickerLabel
                        controls(pager)
                    }
                }
            } else {
                kickerLabel
            }

            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                Text(title)
                    .font(isTitleMonospaced ? DSType.codeTitle : DSType.title)
                    .foregroundStyle(DSColor.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                if let subtitle {
                    Text(subtitle)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)

            content

            footer
                .padding(.top, DSSpacing.lineGap)
        }
        .padding(DSSpacing.lg)
        .dsGlassSurface(in: .rect(cornerRadius: DSRadius.dock, style: .continuous), docked: true)
    }

    private var kickerLabel: some View {
        HStack(spacing: DSSpacing.sm) {
            DSSymbol(name: kickerSystemImage, size: 13)
            Text(kicker)
                .font(DSType.footnoteStrong)
        }
        .foregroundStyle(DSColor.statusNeedsYouText)
    }

    private func controls(_ pager: Pager) -> some View {
        HStack(spacing: DSSpacing.xs) {
            pageButton("chevron.left", label: "Previous question", action: pager.onPrevious)
            Text("\(pager.currentIndex + 1) of \(pager.totalCount)")
                .font(DSType.footnoteStrong)
                .monospacedDigit()
                .fixedSize()
                .foregroundStyle(DSColor.textSecondary)
            pageButton("chevron.right", label: "Next question", action: pager.onNext)
        }
    }

    private func pageButton(_ systemImage: String, label: String, action: (() -> Void)?) -> some View {
        Button {
            action?()
        } label: {
            let tint = action == nil ? DSColor.textTertiary.opacity(0.45) : DSColor.textPrimary
            DSSymbol(name: systemImage, size: 13, tint: tint)
                .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .disabled(action == nil)
        .accessibilityLabel(label)
    }
}
