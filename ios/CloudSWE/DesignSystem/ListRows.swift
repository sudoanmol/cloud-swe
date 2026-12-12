import SwiftUI

// MARK: - Grouped Card & Settings Row

/// Rounded-22 grouped surface container for Settings, Environment, Model Picker, Repo Picker, and Background commands.
struct DSGroupedCard<Content: View>: View {
    let content: Content

    init(@ViewBuilder content: () -> Content) {
        self.content = content()
    }

    var body: some View {
        VStack(spacing: 0) {
            content
        }
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
    }
}

/// Coloured 30x30 icon badge style for Settings rows.
nonisolated enum DSSettingsBadgeTone: Sendable {
    case key
    case model
    case repo
    case environment
    case appearance
    case neutral

    var background: Color {
        switch self {
        case .key: DSColor.badgeKey
        case .model: DSColor.badgeModel
        case .repo: DSColor.badgeRepo
        case .environment: DSColor.badgeEnvironment
        case .appearance: DSColor.badgeAppearance
        case .neutral: DSColor.surfaceSubtle
        }
    }

    var foreground: Color {
        switch self {
        case .neutral: DSColor.textSecondary
        case .key, .model, .repo, .environment, .appearance: DSColor.badgeIconForeground
        }
    }
}

/// Settings-style list row (minHeight 56pt) with optional leading icon badge, title, optional subtitle,
/// trailing value (plain or monospaced), and optional disclosure chevron or checkmark.
struct DSSettingsRow: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let subtitle: String?
    let value: String?
    let isValueMonospaced: Bool
    let isTitleMonospaced: Bool
    let badgeSystemImage: String?
    let badgeTone: DSSettingsBadgeTone
    let showsChevron: Bool
    let isSelected: Bool
    let showsSeparator: Bool

    init(
        title: String,
        subtitle: String? = nil,
        value: String? = nil,
        isValueMonospaced: Bool = false,
        isTitleMonospaced: Bool = false,
        badgeSystemImage: String? = nil,
        badgeTone: DSSettingsBadgeTone = .key,
        showsChevron: Bool = true,
        isSelected: Bool = false,
        showsSeparator: Bool = false
    ) {
        self.title = title
        self.subtitle = subtitle
        self.value = value
        self.isValueMonospaced = isValueMonospaced
        self.isTitleMonospaced = isTitleMonospaced
        self.badgeSystemImage = badgeSystemImage
        self.badgeTone = badgeTone
        self.showsChevron = showsChevron
        self.isSelected = isSelected
        self.showsSeparator = showsSeparator
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: DSSpacing.md) {
                if let badgeSystemImage {
                    Image(systemName: badgeSystemImage)
                        .font(.system(size: 14, weight: .semibold))
                        .foregroundStyle(badgeTone.foreground)
                        .frame(width: DSSize.rowIcon, height: DSSize.rowIcon)
                        .background(
                            badgeTone.background,
                            in: RoundedRectangle(cornerRadius: DSRadius.icon, style: .continuous)
                        )
                        .accessibilityHidden(true)
                }

                // The value and the chevron sit closer to each other than the icon does to the title, which leaves a
                // value such as "Opus 5.5 · Medium" its full width on the narrowest phone.
                HStack(spacing: DSSpacing.sm) {
                    if dynamicTypeSize.isAccessibilitySize {
                        VStack(alignment: .leading, spacing: DSSpacing.xs) {
                            titleBlock
                            if let value {
                                valueLabel(value)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        // The title keeps its line and its size; a value too long for what is left is cut short.
                        titleBlock
                            .layoutPriority(1)

                        Spacer(minLength: 0)

                        if let value {
                            valueLabel(value)
                        }
                    }

                    if isSelected {
                        Image(systemName: "checkmark")
                            .font(.system(size: 16, weight: .bold))
                            .foregroundStyle(DSColor.accent)
                            .accessibilityHidden(true)
                    } else if showsChevron {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(DSColor.chevron)
                            .accessibilityHidden(true)
                    }
                }
            }
            .padding(.horizontal, DSSpacing.lg)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.rowHeight)
            .contentShape(Rectangle())

            if showsSeparator {
                Rectangle()
                    .fill(DSColor.separatorSubtle)
                    .frame(height: DSSize.hairline)
                    .padding(.leading, DSSpacing.lg + (badgeSystemImage != nil ? DSSize.rowIcon + DSSpacing.md : 0))
            }
        }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private var titleBlock: some View {
        VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
            Text(title)
                .font(isTitleMonospaced ? DSType.code : DSType.body)
                .foregroundStyle(DSColor.textPrimary)

            if let subtitle {
                Text(subtitle)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
    }

    private func valueLabel(_ text: String) -> some View {
        Text(text)
            .font(isValueMonospaced ? DSType.codeSmall : DSType.detail)
            .foregroundStyle(DSColor.textSecondary)
            .lineLimit(1)
    }
}

/// Accent add-row (`+ Add variable`) or centered destructive card row (`Sign out`, `Delete environment`).
struct DSActionRow: View {
    enum Style {
        case accent(systemImage: String)
        case destructive
    }

    let title: String
    let style: Style
    let action: () -> Void

    init(_ title: String, style: Style, action: @escaping () -> Void) {
        self.title = title
        self.style = style
        self.action = action
    }

    var body: some View {
        Button(action: action) {
            switch style {
            case .accent(let systemImage):
                HStack(spacing: DSSpacing.sm) {
                    Image(systemName: systemImage)
                        .font(.system(size: 15, weight: .bold))
                        .accessibilityHidden(true)
                    Text(title)
                        .font(DSType.body)
                }
                .foregroundStyle(DSColor.accent)
                .frame(maxWidth: .infinity, minHeight: DSSize.rowHeight, alignment: .leading)
                .padding(.horizontal, DSSpacing.lg)
                .contentShape(Rectangle())

            case .destructive:
                Text(title)
                    .font(DSType.body)
                    .foregroundStyle(DSColor.statusError)
                    .frame(maxWidth: .infinity, minHeight: DSSize.rowHeight, alignment: .center)
                    .padding(.horizontal, DSSpacing.lg)
                    .contentShape(Rectangle())
            }
        }
        .buttonStyle(DSPressButtonStyle(.row))
    }
}

// MARK: - Menu Row

/// Row for custom action popovers and the Session pull-down panel.
/// Prefer system `Menu` for standard toolbar action menus (e.g. the chat `…` button); use `DSMenuRow` inside
/// custom floating panels such as the Session Panel.
struct DSMenuRow<Trailing: View>: View {
    enum Layout {
        /// Leading icon + title + optional trailing detail + optional chevron (Session Panel, 52pt).
        case leadingIcon
        /// Title + trailing icon (Popover/Context action menu, 48pt).
        case trailingIcon
    }

    let title: String
    let systemImage: String
    let layout: Layout
    let isDestructive: Bool
    let showsChevron: Bool
    let trailing: Trailing
    let action: (() -> Void)?

    init(
        _ title: String,
        systemImage: String,
        layout: Layout = .trailingIcon,
        isDestructive: Bool = false,
        showsChevron: Bool = false,
        action: (() -> Void)? = nil,
        @ViewBuilder trailing: () -> Trailing
    ) {
        self.title = title
        self.systemImage = systemImage
        self.layout = layout
        self.isDestructive = isDestructive
        self.showsChevron = showsChevron
        self.action = action
        self.trailing = trailing()
    }

    var body: some View {
        Group {
            if let action {
                Button(action: action) {
                    rowContent
                }
                .buttonStyle(DSPressButtonStyle(.row))
            } else {
                rowContent
            }
        }
    }

    private var rowContent: some View {
        HStack(spacing: DSSpacing.md) {
            if layout == .leadingIcon {
                Image(systemName: systemImage)
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(tintColor)
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
            }

            Text(title)
                .font(DSType.body)
                .foregroundStyle(tintColor)
                .frame(maxWidth: .infinity, alignment: .leading)

            trailing

            if layout == .trailingIcon {
                Image(systemName: systemImage)
                    .font(.system(size: 17, weight: .medium))
                    .foregroundStyle(tintColor)
                    .frame(width: 24, height: 24)
                    .accessibilityHidden(true)
            } else if showsChevron {
                Image(systemName: "chevron.right")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(DSColor.chevron)
                    .frame(width: 16)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, DSSpacing.md)
        .padding(.vertical, DSSpacing.sm)
        .frame(minHeight: layout == .leadingIcon ? DSSize.rowHeight : DSSize.menuRowHeight)
        .contentShape(Rectangle())
    }

    private var tintColor: Color {
        isDestructive ? DSColor.statusError : DSColor.textPrimary
    }
}

extension DSMenuRow where Trailing == EmptyView {
    init(
        _ title: String,
        systemImage: String,
        layout: Layout = .trailingIcon,
        isDestructive: Bool = false,
        showsChevron: Bool = false,
        action: (() -> Void)? = nil
    ) {
        self.init(
            title,
            systemImage: systemImage,
            layout: layout,
            isDestructive: isDestructive,
            showsChevron: showsChevron,
            action: action
        ) {
            EmptyView()
        }
    }
}
