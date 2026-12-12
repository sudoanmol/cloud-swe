import SwiftUI

// MARK: - Sheet Header

/// Reusable modal sheet header with optional drag indicator, matching both board header layouts:
/// 1. Centered title (`New chat`, `Model`, `Repository`, `Command`, `Background commands`) with leading/trailing 44pt buttons.
/// 2. Leading title + subtitle (`Work log`) with trailing close button.
struct DSSheetHeader<Leading: View, Trailing: View>: View {
    enum Layout {
        case centered
        case leadingWithSubtitle(String)
    }

    let title: String
    let layout: Layout
    let showsGrabber: Bool
    let leading: Leading
    let trailing: Trailing

    init(
        title: String,
        subtitle: String? = nil,
        showsGrabber: Bool = true,
        @ViewBuilder leading: () -> Leading,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.layout = subtitle.map { .leadingWithSubtitle($0) } ?? .centered
        self.showsGrabber = showsGrabber
        self.leading = leading()
        self.trailing = trailing()
    }

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            if showsGrabber {
                Capsule()
                    .fill(DSColor.grabber)
                    .frame(width: DSSize.grabberWidth, height: DSSize.grabberHeight)
                    .padding(.top, DSSpacing.sm)
                    .accessibilityHidden(true)
            }

            switch layout {
            case .centered:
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

            case .leadingWithSubtitle(let subtitle):
                HStack(alignment: .center, spacing: DSSpacing.md) {
                    VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                        Text(title)
                            .font(DSType.title)
                            .foregroundStyle(DSColor.textPrimary)
                            .accessibilityAddTraits(.isHeader)

                        Text(subtitle)
                            .font(DSType.footnote)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    trailing
                }
            }
        }
    }

    /// One side of the centred layout. Each side is as wide as the wider of the two, so the title stays centred
    /// when a side is empty or the two differ.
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

extension DSSheetHeader where Leading == EmptyView, Trailing == DSGlassCircleButton {
    /// Convenience initializer for a sheet header with a leading title/subtitle and trailing close button (`Work log`).
    init(
        title: String,
        subtitle: String,
        showsGrabber: Bool = true,
        onClose: @escaping () -> Void
    ) {
        self.init(title: title, subtitle: subtitle, showsGrabber: showsGrabber) {
            EmptyView()
        } trailing: {
            DSGlassCircleButton(.close, appearance: .subtle, action: onClose)
        }
    }
}

extension DSSheetHeader where Leading == DSGlassCircleButton, Trailing == EmptyView {
    /// Convenience initializer for a centered sheet header with a leading close or back button (`New chat`, `Repository`).
    init(
        title: String,
        leadingIcon: DSGlassCircleButton.Icon = .close,
        showsGrabber: Bool = true,
        onLeading: @escaping () -> Void
    ) {
        self.init(title: title, subtitle: nil, showsGrabber: showsGrabber) {
            DSGlassCircleButton(leadingIcon, appearance: .subtle, action: onLeading)
        } trailing: {
            EmptyView()
        }
    }
}

// MARK: - Banner Card

/// Rounded status/info/warning banner card (e.g. "Sandbox stopped…", "No connection…", "The model is busy…").
struct DSBannerCard: View {
    enum Style {
        /// Soft grey card with 8pt status dot (`Sandbox stopped…` in Session panel).
        case neutral(dotTone: DSStatusTone = .idle)
        /// Compact single-line translucent strip with SF Symbol (`No connection…` on Chats offline).
        case compact(systemImage: String)
        /// Tinted amber bordered card (`The model is busy. Trying again in 12s`).
        case warning(systemImage: String)
        /// Tinted red card for inline failure notices.
        case error(systemImage: String)
    }

    let title: String
    let subtitle: String?
    let style: Style

    init(_ title: String, subtitle: String? = nil, style: Style = .neutral()) {
        self.title = title
        self.subtitle = subtitle
        self.style = style
    }

    var body: some View {
        HStack(alignment: subtitle == nil ? .top : .center, spacing: leadingSpacing) {
            leadingAccessory

            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(title)
                    .font(titleFont)
                    .foregroundStyle(titleColor)
                    .fixedSize(horizontal: false, vertical: true)

                if let subtitle {
                    Text(subtitle)
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.vertical, verticalPadding)
        .padding(.horizontal, horizontalPadding)
        .background(backgroundColor, in: RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
        .overlay {
            if let borderColor {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(borderColor, lineWidth: DSSize.hairline)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder
    private var leadingAccessory: some View {
        switch style {
        case .neutral(let dotTone):
            DSStatusDot(tone: dotTone, size: .medium)
                .padding(.top, DSSpacing.xs)
        case .compact(let systemImage):
            Image(systemName: systemImage)
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(DSColor.textSecondary)
                .accessibilityHidden(true)
        case .warning(let systemImage):
            Image(systemName: systemImage)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(DSColor.statusNeedsYouText)
                .accessibilityHidden(true)
        case .error(let systemImage):
            Image(systemName: systemImage)
                .font(.system(size: 16, weight: .semibold))
                .foregroundStyle(DSColor.statusError)
                .accessibilityHidden(true)
        }
    }

    private var titleFont: Font {
        switch style {
        case .neutral, .compact: DSType.footnote
        case .warning, .error: DSType.detailStrong
        }
    }

    private var titleColor: Color {
        switch style {
        case .neutral, .compact: DSColor.textSecondary
        case .warning, .error: DSColor.textPrimary
        }
    }

    private var backgroundColor: Color {
        switch style {
        case .neutral: DSColor.surfaceSubtle
        case .compact: DSColor.surfaceControl
        case .warning: DSColor.statusNeedsYouSoft
        case .error: DSColor.statusErrorSoft
        }
    }

    private var borderColor: Color? {
        switch style {
        case .warning: DSColor.statusNeedsYouBorder
        case .neutral, .compact, .error: nil
        }
    }

    private var cornerRadius: CGFloat {
        switch style {
        case .neutral: DSRadius.block
        case .compact: DSRadius.control
        case .warning, .error: DSRadius.block
        }
    }

    private var leadingSpacing: CGFloat {
        switch style {
        case .compact: DSSpacing.sm
        case .neutral: DSSpacing.md
        case .warning, .error: DSSpacing.md
        }
    }

    private var verticalPadding: CGFloat {
        switch style {
        case .compact: DSSpacing.sm
        case .neutral, .warning, .error: DSSpacing.md
        }
    }

    private var horizontalPadding: CGFloat {
        switch style {
        case .compact: DSSpacing.md
        case .neutral, .warning, .error: DSSpacing.lg
        }
    }
}

// MARK: - Docked Request Card Shell

/// Floating bottom-docked glass card shell shared by Chat Question (10) and Secret Request (11).
struct DSDockedRequestCard<Content: View, Footer: View>: View {
    struct Pager {
        let currentIndex: Int
        let totalCount: Int
        let onPrevious: (() -> Void)?
        let onNext: (() -> Void)?
    }

    let kicker: String
    let kickerSystemImage: String
    let title: String
    let isTitleMonospaced: Bool
    let subtitle: String?
    let pager: Pager?
    let content: Content
    let footer: Footer

    init(
        kicker: String,
        kickerSystemImage: String,
        title: String,
        isTitleMonospaced: Bool = false,
        subtitle: String? = nil,
        pager: Pager? = nil,
        @ViewBuilder content: () -> Content,
        @ViewBuilder footer: () -> Footer
    ) {
        self.kicker = kicker
        self.kickerSystemImage = kickerSystemImage
        self.title = title
        self.isTitleMonospaced = isTitleMonospaced
        self.subtitle = subtitle
        self.pager = pager
        self.content = content()
        self.footer = footer()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            if let pager, pager.totalCount > 1 {
                // At the largest text sizes the two don't fit on one row, and "1 of 2" would be cut.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: DSSpacing.sm) {
                        kickerLabel
                        Spacer(minLength: DSSpacing.sm)
                        pagerControls(pager)
                    }
                    VStack(alignment: .leading, spacing: 0) {
                        kickerLabel
                        pagerControls(pager)
                    }
                }
            } else {
                kickerLabel
            }

            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                Text(title)
                    .font(isTitleMonospaced ? DSType.codeTitle : DSType.title)
                    .foregroundStyle(DSColor.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)

                if let subtitle {
                    Text(subtitle)
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            content

            footer
                .padding(.top, DSSpacing.lineGap)
        }
        .padding(.top, DSSpacing.lg)
        .padding(.horizontal, DSSpacing.lg)
        .padding(.bottom, DSSpacing.lg)
        .dsGlassSurface(
            in: RoundedRectangle(cornerRadius: DSRadius.dock, style: .continuous),
            docked: true
        )
    }

    private var kickerLabel: some View {
        HStack(spacing: DSSpacing.sm) {
            Image(systemName: kickerSystemImage)
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(DSColor.statusNeedsYouText)
                .accessibilityHidden(true)

            Text(kicker)
                .font(DSType.footnoteStrong)
                .foregroundStyle(DSColor.statusNeedsYouText)
        }
    }

    private func pagerControls(_ pager: Pager) -> some View {
        HStack(spacing: DSSpacing.xs) {
            Button {
                pager.onPrevious?()
            } label: {
                Image(systemName: "chevron.left")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(pager.onPrevious != nil ? DSColor.textPrimary : DSColor.textTertiary.opacity(0.45))
                    .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(pager.onPrevious == nil)
            .accessibilityLabel("Previous question")

            Text("\(pager.currentIndex + 1) of \(pager.totalCount)")
                .font(DSType.footnoteStrong)
                .monospacedDigit()
                .fixedSize()
                .foregroundStyle(DSColor.textSecondary)

            Button {
                pager.onNext?()
            } label: {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(pager.onNext != nil ? DSColor.textPrimary : DSColor.textTertiary.opacity(0.45))
                    .frame(width: DSSize.minTapTarget, height: DSSize.minTapTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .disabled(pager.onNext == nil)
            .accessibilityLabel("Next question")
        }
    }
}

// MARK: - Empty / Notice State View

/// Centered empty, waking, or blocked state view shared across Inbox, Chats, Search, Changes, and Files.
struct DSEmptyStateView: View {
    let systemImage: String?
    let isLoading: Bool
    let title: String
    /// Only for what the person can't see and needs to know, such as an error. An empty list needs no sentence.
    let message: String?
    let actionTitle: String?
    let action: (() -> Void)?

    init(
        systemImage: String? = nil,
        isLoading: Bool = false,
        title: String,
        message: String? = nil,
        actionTitle: String? = nil,
        action: (() -> Void)? = nil
    ) {
        self.systemImage = systemImage
        self.isLoading = isLoading
        self.title = title
        self.message = message
        self.actionTitle = actionTitle
        self.action = action
    }

    var body: some View {
        VStack(spacing: DSSpacing.sm) {
            ZStack {
                Circle()
                    .fill(DSColor.surfaceControl)
                    .frame(width: 64, height: 64)

                if isLoading {
                    ProgressView()
                        .tint(DSColor.accent)
                } else if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 26, weight: .medium))
                        .foregroundStyle(DSColor.textSecondary)
                        .accessibilityHidden(true)
                }
            }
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
                DSPrimaryButton(actionTitle, style: .accent, size: .regular, action: action)
                    .padding(.top, DSSpacing.lg)
            }
        }
        .padding(.horizontal, DSSpacing.xxl)
    }
}
