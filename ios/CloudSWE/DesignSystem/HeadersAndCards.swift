import SwiftUI

/// A sheet's title between its buttons.
struct DSSheetHeader<Leading: View, Trailing: View>: View {
    let title: String
    var showsGrabber = true
    @ViewBuilder let leading: Leading
    @ViewBuilder let trailing: Trailing

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            if showsGrabber {
                Capsule()
                    .fill(DSColor.grabber)
                    .frame(width: 36, height: 5)
                    .padding(.top, DSSpacing.sm)
                    .accessibilityHidden(true)
            }

            HStack(spacing: DSSpacing.sm) {
                side(.leading) { leading }
                Text(title)
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity)
                    .accessibilityAddTraits(.isHeader)
                side(.trailing) { trailing }
            }
            .frame(minHeight: DSSize.circleButton)
        }
    }

    /// Each side is as wide as the wider of the two, so the title stays centred when a side is empty or the two
    /// differ.
    private func side(_ alignment: Alignment, @ViewBuilder content: () -> some View) -> some View {
        ZStack(alignment: alignment) {
            Group {
                leading
                trailing
            }
            .hidden()
            .accessibilityHidden(true)
            content()
        }
        .frame(minWidth: DSSize.circleButton, alignment: alignment)
    }
}

/// A row that becomes a column at the accessibility text sizes, where its parts no longer fit side by side.
struct DSAdaptiveRow<Content: View>: View {
    var spacing = DSSpacing.sm
    var columnSpacing = DSSpacing.sm
    @ViewBuilder let content: Content
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    var body: some View {
        let layout = dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: columnSpacing))
            : AnyLayout(HStackLayout(spacing: spacing))
        layout { content }
    }
}

/// A notice inside a screen or card.
struct DSBannerCard: View {
    enum Style {
        /// A quiet line, for a state such as being offline.
        case compact(systemImage: String)
        /// A tinted card, for something that failed.
        case error(systemImage: String)
    }

    let title: String
    var subtitle: String?
    let style: Style

    var body: some View {
        Group {
            switch style {
            case .compact(let systemImage):
                content(systemImage, size: 14, tint: DSColor.textSecondary, spacing: DSSpacing.sm)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .padding(.vertical, DSSpacing.sm)
                    .padding(.horizontal, DSSpacing.md)
                    .background(DSColor.surfaceControl, in: .rect(cornerRadius: DSRadius.control, style: .continuous))
            case .error(let systemImage):
                content(systemImage, size: 16, tint: DSColor.statusError, spacing: DSSpacing.md)
                    .font(DSType.detailStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .padding(.vertical, DSSpacing.md)
                    .padding(.horizontal, DSSpacing.lg)
                    .background(DSColor.statusErrorSoft, in: .rect(cornerRadius: DSRadius.block, style: .continuous))
            }
        }
        .accessibilityElement(children: .combine)
    }

    private func content(_ systemImage: String, size: CGFloat, tint: Color, spacing: CGFloat) -> some View {
        HStack(alignment: subtitle == nil ? .top : .center, spacing: spacing) {
            DSSymbol(name: systemImage, size: size, tint: tint)
            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(title)
                if let subtitle {
                    Text(subtitle)
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                }
            }
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
    }
}

/// What a screen shows when it has nothing to list: empty, waking or failed.
struct DSEmptyStateView: View {
    let systemImage: String
    let title: String
    /// Only for what the person can't see and needs to know, such as an error. An empty list needs no sentence.
    var message: String?
    var actionTitle: String?
    var action: (() -> Void)?

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            DSSymbol(name: systemImage, size: 26, weight: .medium, tint: DSColor.textSecondary)
                .frame(width: 64, height: 64)
                .background(DSColor.surfaceControl, in: Circle())
                .padding(.bottom, DSSpacing.md)

            Text(title)
                .font(DSType.title)
                .foregroundStyle(DSColor.textPrimary)
                .multilineTextAlignment(.center)
                .accessibilityAddTraits(.isHeader)

            if let message {
                Text(message)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .multilineTextAlignment(.center)
                    .frame(maxWidth: 280)
            }

            if let actionTitle, let action {
                DSPrimaryButton(title: actionTitle, action: action)
                    .padding(.top, DSSpacing.lg)
            }
        }
        .padding(.horizontal, DSSpacing.xxl)
    }
}
