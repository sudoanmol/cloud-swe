import SwiftUI

// MARK: - Primary Button

/// Rounded pill primary CTA matching the board's three visual sizes (`large` 56pt full-width,
/// `regular` 44pt pill, `compact` 36pt inline card pill with a 44pt tap region).
struct DSPrimaryButton: View {
    enum Style {
        /// Purple accent fill with high-contrast label (`Save key`, `Next`, `Save secret`, `New chat`).
        case accent
        /// Inverted ink fill (`Continue with GitHub` on Sign in).
        case inverted
        /// Soft destructive red pill (`Stop` in Background commands).
        case destructiveTinted
    }

    enum Size {
        /// 56pt full-width pill (onboarding primary actions).
        case large
        /// 44pt pill (docked request cards, empty states).
        case regular
        /// 36pt visual pill inside cards, wrapped in a 44pt hit target (`Enter secret`, `Answer`, `Stop`).
        case compact

        var minHeight: CGFloat {
            switch self {
            case .large: DSSize.primaryButtonLarge
            case .regular: DSSize.primaryButtonRegular
            case .compact: DSSize.primaryButtonCompact
            }
        }

        var horizontalPadding: CGFloat {
            switch self {
            case .large: DSSpacing.xxl
            case .regular: DSSpacing.xxl
            case .compact: 18
            }
        }

        var font: Font {
            switch self {
            case .large: DSType.rowTitleSemibold
            case .regular: DSType.bodySemibold
            case .compact: DSType.subheadlineSemibold
            }
        }
    }

    let title: String
    let systemImage: String?
    let style: Style
    let size: Size
    let fullWidth: Bool
    let isLoading: Bool
    let isDisabled: Bool
    let action: () -> Void

    init(
        _ title: String,
        systemImage: String? = nil,
        style: Style = .accent,
        size: Size = .regular,
        fullWidth: Bool = false,
        isLoading: Bool = false,
        isDisabled: Bool = false,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.style = style
        self.size = size
        self.fullWidth = fullWidth
        self.isLoading = isLoading
        self.isDisabled = isDisabled
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.sm) {
                if isLoading {
                    ProgressView()
                        .tint(foregroundColor)
                } else if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 16, weight: .semibold))
                        .accessibilityHidden(true)
                }
                Text(title)
                    .font(size.font)
                    .lineLimit(2)
                    .multilineTextAlignment(.center)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, size.horizontalPadding)
            .padding(.vertical, DSSpacing.sm)
            .frame(maxWidth: fullWidth ? .infinity : nil, minHeight: size.minHeight)
            .background(backgroundColor, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isDisabled || isLoading)
        .opacity(isDisabled ? 0.45 : 1.0)
    }

    private var backgroundColor: Color {
        switch style {
        case .accent: DSColor.accent
        case .inverted: DSColor.invertedSurface
        case .destructiveTinted: DSColor.statusErrorSoft
        }
    }

    private var foregroundColor: Color {
        switch style {
        case .accent: DSColor.textOnAccent
        case .inverted: DSColor.textOnInverted
        case .destructiveTinted: DSColor.statusError
        }
    }
}

// MARK: - Secondary Button

/// Secondary pill or text button (`Decline`, `Paste`, `Try again`, `I'll add it later`).
struct DSSecondaryButton: View {
    enum Style {
        /// Subtle filled capsule (`Decline` on Inbox card, `Paste` inside key field).
        case filled
        /// Bordered capsule (`Try again` on inline failure state).
        case outlined
        /// Text-only secondary action (`Decline` on docked request cards, `I'll add it later`).
        case plain
        /// Surface-filled pill (`Wrap`, `Copy path` on File view).
        case surface
    }

    let title: String
    let systemImage: String?
    let style: Style
    let isDisabled: Bool
    let action: () -> Void

    init(
        _ title: String,
        systemImage: String? = nil,
        style: Style = .filled,
        isDisabled: Bool = false,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.systemImage = systemImage
        self.style = style
        self.isDisabled = isDisabled
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.xs) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 14, weight: .semibold))
                        .accessibilityHidden(true)
                }
                Text(title)
                    .font(labelFont)
                    .lineLimit(2)
            }
            .foregroundStyle(foregroundColor)
            .padding(.horizontal, horizontalPadding)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: visualMinHeight)
            .background(backgroundView)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isDisabled)
        .opacity(isDisabled ? 0.45 : 1.0)
    }

    private var labelFont: Font {
        switch style {
        case .filled, .outlined: DSType.subheadlineSemibold
        case .plain: DSType.subheadlineMedium
        case .surface: DSType.footnoteMedium
        }
    }

    private var foregroundColor: Color {
        switch style {
        case .filled, .outlined, .surface: DSColor.textPrimary
        case .plain: DSColor.textSecondary
        }
    }

    private var horizontalPadding: CGFloat {
        switch style {
        case .filled: 18
        case .outlined: DSSpacing.lg
        case .plain: DSSpacing.sm
        case .surface: DSSpacing.md
        }
    }

    private var visualMinHeight: CGFloat {
        switch style {
        case .filled, .outlined: DSSize.primaryButtonCompact
        case .plain: DSSize.minTapTarget
        case .surface: DSSize.chipHeight
        }
    }

    @ViewBuilder
    private var backgroundView: some View {
        switch style {
        case .filled:
            Capsule().fill(DSColor.surfaceSubtle)
        case .outlined:
            Capsule().strokeBorder(DSColor.borderSubtle, lineWidth: 1)
        case .plain:
            Color.clear
        case .surface:
            Capsule().fill(DSColor.surface)
        }
    }
}

// MARK: - Filter Chip

/// Selectable horizontal filter chip (`All`, `Running 2`, `Needs you 2`, `Archived`).
/// Renders as a 32pt visual capsule inside a 44pt minimum tap region.
struct DSFilterChip: View {
    enum CountTone {
        case accent
        case warning
        case neutral

        var color: Color {
            switch self {
            case .accent: DSColor.accent
            case .warning: DSColor.statusNeedsYouText
            case .neutral: DSColor.textSecondary
            }
        }
    }

    let title: String
    let count: Int?
    let countTone: CountTone
    let isSelected: Bool
    let action: () -> Void

    init(
        _ title: String,
        count: Int? = nil,
        countTone: CountTone = .accent,
        isSelected: Bool,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.count = count
        self.countTone = countTone
        self.isSelected = isSelected
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.xs) {
                Text(title)
                    .font(isSelected ? DSType.captionSemibold : DSType.captionMedium)
                    .foregroundStyle(isSelected ? DSColor.textOnInverted : DSColor.textPrimary)

                if let count, count > 0 {
                    Text("\(count)")
                        .font(DSType.captionSemibold)
                        .monospacedDigit()
                        .foregroundStyle(isSelected ? DSColor.textOnInverted : countTone.color)
                }
            }
            .lineLimit(1)
            .padding(.horizontal, DSSpacing.ml)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.chipHeight)
            .background(isSelected ? DSColor.invertedSurface : DSColor.surfaceSubtle, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .accessibilityAddTraits(isSelected ? [.isButton, .isSelected] : .isButton)
        .accessibilityLabel(accessibilityLabel)
    }

    private var accessibilityLabel: String {
        if let count, count > 0 {
            return "\(title), \(count)"
        }
        return title
    }
}

// MARK: - Dropdown / Metadata Chip

/// Tappable pill chip with optional leading icon, optional secondary label, and trailing chevron
/// (`cloud-swe ⌄`, `Opus 5.5 Medium ⌄`, `Changes ⌄`, `retry-429 → origin/main ⌄`).
struct DSDropdownChip: View {
    enum Surface {
        /// Translucent control fill inside the composer (`surfaceControl`).
        case control
        /// Screen-background pill inside sheets (`New chat`).
        case background
        /// Elevated card surface pill (`Changes` scope/ref selectors).
        case surface

        var fill: Color {
            switch self {
            case .control: DSColor.surfaceControl
            case .background: DSColor.background
            case .surface: DSColor.surface
            }
        }
    }

    let title: String
    let secondaryTitle: String?
    let systemImage: String?
    let iconColor: Color
    let isMonospaced: Bool
    let showsChevron: Bool
    let surface: Surface
    let action: () -> Void

    init(
        _ title: String,
        secondaryTitle: String? = nil,
        systemImage: String? = nil,
        iconColor: Color = DSColor.textPrimary,
        isMonospaced: Bool = false,
        showsChevron: Bool = true,
        surface: Surface = .control,
        action: @escaping () -> Void
    ) {
        self.title = title
        self.secondaryTitle = secondaryTitle
        self.systemImage = systemImage
        self.iconColor = iconColor
        self.isMonospaced = isMonospaced
        self.showsChevron = showsChevron
        self.surface = surface
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            HStack(spacing: DSSpacing.xs) {
                if let systemImage {
                    Image(systemName: systemImage)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(iconColor)
                        .accessibilityHidden(true)
                }

                HStack(spacing: DSSpacing.xxs) {
                    Text(title)
                        .font(isMonospaced ? DSType.monoCode : DSType.captionSemibold)
                        .foregroundStyle(DSColor.textPrimary)

                    if let secondaryTitle {
                        Text(secondaryTitle)
                            .font(DSType.captionMedium)
                            .foregroundStyle(DSColor.textSecondary)
                    }
                }
                .lineLimit(1)

                if showsChevron {
                    Image(systemName: "chevron.down")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(DSColor.textTertiary)
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, DSSpacing.md)
            .padding(.vertical, DSSpacing.xs)
            .frame(minHeight: DSSize.dropdownChipHeight)
            .background(surface.fill, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
        }
        .buttonStyle(DSPressButtonStyle())
        .accessibilityLabel(secondaryTitle.map { "\(title) \($0)" } ?? title)
    }
}
