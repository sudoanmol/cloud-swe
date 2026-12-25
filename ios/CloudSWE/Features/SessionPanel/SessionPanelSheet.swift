import SwiftUI

/// The panel the chat's title pill pulls down. It takes a session snapshot and reads one changes summary
/// when it opens; every row goes to its screen. The card is inset 12pt from the screen's sides,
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
            SessionPanelRow(
                title: "Changes", systemImage: "plusminus", hint: "Opens the changes",
                action: { open(.changes(session.id)) }
            ) {
                changesValue
            }
            SessionPanelRow(
                title: "Files", systemImage: "folder", hint: "Opens the sandbox files",
                action: { open(.files(session.id, path: nil)) }
            ) {
                if session.workspace.state.known != .running {
                    value(SessionPanelText.sandboxRowValue(session.workspace.state))
                }
            }
            SessionPanelRow(
                title: "Background commands", systemImage: "terminal", hint: "Opens the background commands",
                action: { open(.backgroundCommands(session.id)) }
            ) {
                let running = session.backgroundCommands.count(where: \.isOpen)
                if running > 0 {
                    value("\(running) running")
                } else if !session.backgroundCommands.isEmpty {
                    value("\(session.backgroundCommands.count) ended")
                }
            }
            DSSeparator()
            SessionPanelRow(title: "Usage", systemImage: "chart.bar") {
                value(SessionPanelText.usage(session.usage))
                    .fixedSize(horizontal: false, vertical: true)
            }
        }
    }

    private func card<Content: View>(_ content: Content) -> some View {
        content
            .padding(.top, DSSpacing.sm)
            .padding(.horizontal, DSSpacing.sm)
            .padding(.bottom, DSSpacing.md)
            .modifier(PanelCardChrome())
            .padding(.horizontal, DSSpacing.dockMargin)
    }

    // MARK: Header

    private var header: some View {
        HStack(alignment: .top, spacing: DSSpacing.sm) {
            DSGlassCircleButton(icon: .close, appearance: .subtle) { navigator.dismissSheet() }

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

                if let wait = session.workspace.wait {
                    Text(SandboxWaitText.sentence(wait))
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.top, DSSpacing.lineGap)
        }
        .padding(.horizontal, DSSpacing.sm)
        .padding(.top, DSSpacing.sm)
        .padding(.bottom, DSSpacing.md)
    }

    // MARK: Row values

    private func value(_ text: String) -> some View {
        Text(text)
            .font(DSType.detail)
            .foregroundStyle(DSColor.textSecondary)
    }

    @ViewBuilder private var changesValue: some View {
        switch model.changes {
        case .loading:
            ProgressView()
                .controlSize(.small)
                .accessibilityLabel("Loading changes")
        case .loaded(let totals):
            DSAdaptiveRow(columnSpacing: DSSpacing.lineGap) {
                value("\(totals.files) \(totals.files == 1 ? "file" : "files")")
                    .lineLimit(1)
                DSDiffCountLabel(additions: totals.added, deletions: totals.removed, font: DSType.detail)
            }
        case .asleep:
            value(SessionPanelText.sandboxRowValue(session.workspace.state))
        case .noRepository:
            value("No repository")
        case .unavailable:
            value("Not loaded")
        }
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
    var hint = ""
    var action: (() -> Void)?
    @ViewBuilder let trailing: Trailing

    var body: some View {
        if let action {
            Button(action: action) { content }
                .buttonStyle(DSPressButtonStyle(.row))
                .accessibilityHint(hint)
        } else {
            content
        }
    }

    private var content: some View {
        HStack(alignment: dynamicTypeSize.isAccessibilitySize ? .top : .center, spacing: DSSpacing.md) {
            DSSymbol(name: systemImage, size: 20, weight: .medium, tint: DSColor.textPrimary)
                .frame(width: 24, height: 24)

            DSAdaptiveRow(columnSpacing: DSSpacing.lineGap) {
                Text(title)
                    .font(DSType.body)
                    .foregroundStyle(DSColor.textPrimary)
                    .frame(maxWidth: .infinity, alignment: .leading)
                // The value takes the width it needs first, so a long one isn't squeezed into half the row.
                trailing
                    .layoutPriority(1)
            }

            if action != nil {
                DSSymbol(name: "chevron.right", size: 14, tint: DSColor.chevron)
                    .frame(width: 16)
            }
        }
        .padding(.horizontal, DSSpacing.md)
        .frame(minHeight: DSSize.rowHeight)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}
