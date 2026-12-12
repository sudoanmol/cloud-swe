import SwiftUI

/// 16 and 16c: the panel the chat's title pill pulls down. It takes a session snapshot and reads one changes summary
/// when it opens; every row goes to its screen. The card is inset 12pt from the screen's sides as the board draws it,
/// and it scrolls when the text is too large to fit.
struct SessionPanelSheet: View {
    let session: Session

    @Environment(Navigator.self) private var navigator
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var model: SessionPanelModel

    init(session: Session, service: any CloudService) {
        self.session = session
        _model = State(initialValue: SessionPanelModel(session: session, service: service))
    }

    var body: some View {
        ViewThatFits(in: .vertical) {
            card(content)
            ScrollView {
                card(content)
            }
            .scrollBounceBehavior(.basedOnSize)
        }
        .task { await model.load() }
    }

    private var content: some View {
        VStack(spacing: 0) {
            header
            changesRow
            filesRow
            workLogRow
            backgroundRow

            Rectangle()
                .fill(DSColor.separatorSubtle)
                .frame(height: DSSize.hairline)

            usageRow

            if let banner = SessionPanelText.sandboxBanner(session.workspace.state) {
                DSBannerCard(banner, style: .neutral())
            }
        }
    }

    private func card<Content: View>(_ content: Content) -> some View {
        content
            .padding(.top, DSSpacing.sm)
            .padding(.horizontal, DSSpacing.sm)
            .padding(.bottom, DSSpacing.md)
            .background(DSColor.surfaceElevated, in: RoundedRectangle(cornerRadius: DSRadius.dock, style: .continuous))
            // The elevated surface lets a little through; over a chat the text behind would show in the card.
            .background(DSColor.background, in: RoundedRectangle(cornerRadius: DSRadius.dock, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DSRadius.dock, style: .continuous)
                    .strokeBorder(DSColor.glassBorder, lineWidth: DSSize.hairline)
            }
            .shadow(color: DSColor.shadow, radius: 24, x: 0, y: 18)
            .padding(.horizontal, DSSpacing.dockMargin)
    }

    // MARK: Header

    private var header: some View {
        HStack(alignment: .top, spacing: DSSpacing.sm) {
            DSGlassCircleButton(.close, appearance: .subtle) { navigator.dismissSheet() }

            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(session.title ?? "New chat")
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .fixedSize(horizontal: false, vertical: true)
                    .accessibilityAddTraits(.isHeader)

                // The dot sits in a slot one line tall, so it stays beside the first line when the repository's name
                // wraps.
                HStack(alignment: .top, spacing: DSSpacing.xs) {
                    if !dynamicTypeSize.isAccessibilitySize {
                        DSStatusDot(tone: SessionPanelText.statusTone(session), size: .small)
                            .frame(height: DSSize.statusDotSlot)
                            .accessibilityHidden(true)
                    }
                    Text(SessionPanelText.header(session))
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, DSSpacing.lineGap)
        }
        .padding(.leading, DSSpacing.sm)
        .padding(.trailing, DSSpacing.sm)
        .padding(.top, DSSpacing.sm)
        .padding(.bottom, DSSpacing.md)
    }

    // MARK: Rows

    private var changesRow: some View {
        SessionPanelRow(
            "Changes", systemImage: "plusminus", accessibilityHint: "Opens the changes",
            action: { open(.changes(session.id)) }
        ) {
            changesValue
        }
    }

    private var filesRow: some View {
        SessionPanelRow(
            "Files", systemImage: "folder", accessibilityHint: "Opens the sandbox files",
            action: { open(.files(session.id, path: nil)) }
        ) {
            asleepValue
        }
    }

    private var workLogRow: some View {
        SessionPanelRow(
            "Work log", systemImage: "list.bullet", accessibilityHint: "Opens the work log",
            action: { open(.workLog(session.id, turn: nil)) }
        ) {
            EmptyView()
        }
    }

    private var backgroundRow: some View {
        SessionPanelRow(
            "Background commands", systemImage: "terminal", accessibilityHint: "Opens the background commands",
            action: { open(.backgroundCommands(session.id)) }
        ) {
            backgroundValue
        }
    }

    private var usageRow: some View {
        SessionPanelRow("Usage", systemImage: "chart.bar", showsChevron: false) {
            Text(SessionPanelText.usage(session.usage))
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
                .fixedSize(horizontal: false, vertical: true)
        }
    }

    // MARK: Row values

    @ViewBuilder private var changesValue: some View {
        switch model.changes {
        case .loading:
            ProgressView()
                .controlSize(.small)
                .accessibilityLabel("Loading changes")
        case .loaded(let totals):
            let layout =
                dynamicTypeSize.isAccessibilitySize
                ? AnyLayout(VStackLayout(alignment: .leading, spacing: DSSpacing.lineGap))
                : AnyLayout(HStackLayout(spacing: DSSpacing.sm))
            layout {
                Text(SessionPanelText.fileCount(totals.files))
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .lineLimit(1)
                DSDiffCountLabel(additions: totals.added, deletions: totals.removed, font: DSType.detail)
            }
        case .asleep:
            Text(SessionPanelText.sandboxRowValue(session.workspace.state))
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
        case .noRepository:
            Text("No repository")
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
        case .unavailable:
            Text("Not loaded")
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
        }
    }

    private var asleepValue: some View {
        Group {
            if session.workspace.state.known != .running {
                Text(SessionPanelText.sandboxRowValue(session.workspace.state))
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
    }

    private var backgroundValue: some View {
        Group {
            if let count = SessionPanelText.commandCount(running: runningCommands, ended: endedCommands) {
                Text(count)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
    }

    private var runningCommands: Int {
        session.backgroundCommands.count { SessionPanelText.isOpen($0.state) }
    }

    private var endedCommands: Int {
        session.backgroundCommands.count { !SessionPanelText.isOpen($0.state) }
    }

    private func open(_ route: Route) {
        navigator.dismissSheet()
        navigator.open(route)
    }
}

/// One 52pt row of the panel: a leading icon, the title, a trailing value, and a chevron. The value moves under the
/// title at the largest text sizes.
private struct SessionPanelRow<Trailing: View>: View {
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    let title: String
    let systemImage: String
    let showsChevron: Bool
    let accessibilityHint: String?
    let action: (() -> Void)?
    @ViewBuilder let trailing: () -> Trailing

    init(
        _ title: String, systemImage: String, showsChevron: Bool = true, accessibilityHint: String? = nil,
        action: (() -> Void)? = nil, @ViewBuilder trailing: @escaping () -> Trailing
    ) {
        self.title = title
        self.systemImage = systemImage
        self.showsChevron = showsChevron
        self.accessibilityHint = accessibilityHint
        self.action = action
        self.trailing = trailing
    }

    var body: some View {
        if let action {
            Button(action: action) { content }
                .buttonStyle(DSPressButtonStyle(.row))
                .accessibilityHint(accessibilityHint ?? "")
        } else {
            content
        }
    }

    private var content: some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DSSpacing.lineGap))
            : AnyLayout(HStackLayout(spacing: DSSpacing.sm))

        return HStack(alignment: dynamicTypeSize.isAccessibilitySize ? .top : .center, spacing: DSSpacing.md) {
            Image(systemName: systemImage)
                .font(.system(size: 20, weight: .medium))
                .foregroundStyle(DSColor.textPrimary)
                .frame(width: 24, height: 24)
                .accessibilityHidden(true)

            layout {
                Text(title)
                    .font(DSType.body)
                    .foregroundStyle(DSColor.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // The value takes the width it needs first, so a long one isn't squeezed into half the row.
                trailing()
                    .layoutPriority(1)
            }

            if showsChevron {
                Image(systemName: "chevron.right")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(DSColor.chevron)
                    .frame(width: 16)
                    .accessibilityHidden(true)
            }
        }
        .padding(.horizontal, DSSpacing.md)
        .frame(minHeight: DSSize.rowHeight)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
