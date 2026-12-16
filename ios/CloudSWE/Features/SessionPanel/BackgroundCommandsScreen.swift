import SwiftUI

/// The background commands of a session, running first, then the ones that ended. A running command's text opens
/// its output; its Stop pill asks the server to stop it. A sleeping sandbox only confirms `stopping`.
struct BackgroundCommandsScreen: View {
    let session: Session
    let service: any CloudService
    let now: () -> Date

    @Environment(\.dismiss) private var dismiss
    @Environment(Navigator.self) private var navigator
    @State private var model: BackgroundCommandsModel
    /// While on screen, the output screen hands this list each command it reads.
    @State private var listening: UUID?

    init(session: Session, service: any CloudService, now: @escaping () -> Date = Date.init) {
        self.session = session
        self.service = service
        self.now = now
        _model = State(initialValue: BackgroundCommandsModel(session: session, service: service))
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DSColor.background)
        .presentationDetents([.fraction(0.83), .large])
        .presentationDragIndicator(.visible)
        .onChange(of: session.backgroundCommands) { _, _ in model.adopt(session) }
        .onAppear { listening = BackgroundCommandReads.listen(in: session.id, model.observe) }
        .onDisappear { listening.map { BackgroundCommandReads.stop($0, in: session.id) } }
        .alert("Couldn't stop the command", isPresented: failureShown) {
            Button("OK", role: .cancel) {}
        } message: {
            Text(ChatText.failure(model.failure ?? .noAnswer))
        }
    }

    // MARK: Header

    private var header: some View {
        DSSheetHeader(title: "Background commands", showsGrabber: false) {
            EmptyView()
        } trailing: {
            DSGlassCircleButton(.close, appearance: .muted) { dismiss() }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.sm)
    }

    // MARK: List

    @ViewBuilder private var content: some View {
        if model.commands.isEmpty {
            DSEmptyStateView(systemImage: "terminal", title: "No background commands")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: 0) {
                    if !model.running.isEmpty {
                        section("Running · \(model.running.count)", commands: model.running, running: true)
                    }
                    if !model.ended.isEmpty {
                        section("Ended", commands: model.ended, running: false)
                            .padding(.top, DSSpacing.xxl)
                    }
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.bottom, DSSpacing.xxl)
            }
        }
    }

    private func section(_ title: String, commands: [BackgroundCommand], running: Bool) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            DSSectionHeader(title, alignment: .flush)
                .padding(.top, running ? DSSpacing.md : 0)
                .padding(.bottom, DSSpacing.sm)

            DSGroupedCard {
                ForEach(Array(commands.enumerated()), id: \.element.id) { index, command in
                    if index > 0 {
                        Rectangle()
                            .fill(DSColor.separatorSubtle)
                            .frame(height: DSSize.hairline)
                    }
                    row(command, running: running)
                }
            }
        }
    }

    @ViewBuilder private func row(_ command: BackgroundCommand, running: Bool) -> some View {
        let asleep = session.workspace.state.known != .running
        if running {
            HStack(spacing: DSSpacing.md) {
                Button {
                    openOutput(command)
                } label: {
                    commandLabel(command, asleep: asleep)
                }
                .buttonStyle(DSPressButtonStyle(.row))
                .accessibilityHint("Opens its output")

                if SessionPanelText.isOpen(command.state),
                    command.state != .starting
                {
                    if model.isStopping(command) {
                        ProgressView()
                            .controlSize(.small)
                            .accessibilityLabel("Stopping \(command.command)")
                    } else if !isBecomingStopped(command) {
                        DSPrimaryButton("Stop", style: .destructiveTinted, size: .compact) {
                            Task { await model.stop(command) }
                        }
                        .accessibilityLabel("Stop \(command.command)")
                    }
                }
            }
            .padding(.leading, DSSpacing.lg)
            .padding(.trailing, DSSpacing.sm)
            .padding(.vertical, DSSpacing.md)
        } else {
            Button {
                openOutput(command)
            } label: {
                HStack(spacing: DSSpacing.md) {
                    commandLabel(command, asleep: asleep)
                    Image(systemName: "chevron.right")
                        .font(.system(size: 14, weight: .medium))
                        .foregroundStyle(DSColor.chevron)
                        .frame(width: 16)
                        .accessibilityHidden(true)
                }
                .padding(.leading, DSSpacing.lg)
                .padding(.trailing, DSSpacing.lg)
                .padding(.vertical, DSSpacing.md)
                .contentShape(Rectangle())
                .accessibilityElement(children: .combine)
            }
            .buttonStyle(DSPressButtonStyle(.row))
        }
    }

    private func commandLabel(_ command: BackgroundCommand, asleep: Bool) -> some View {
        HStack(spacing: DSSpacing.md) {
            DSStatusDot(tone: SessionPanelText.commandTone(command), size: .medium)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(command.command)
                    .font(DSType.codeStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text(SessionPanelText.commandSubtitle(command, asleep: asleep, now: now()))
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private func isBecomingStopped(_ command: BackgroundCommand) -> Bool {
        if case .running(let stopping) = command.state { return stopping }
        return false
    }

    private func openOutput(_ command: BackgroundCommand) {
        navigator.open(.backgroundOutput(session.id, commandID: command.id.rawValue))
    }

    private var failureShown: Binding<Bool> {
        Binding(
            get: { model.failure != nil },
            set: { shown in
                if !shown { model.failure = nil }
            })
    }
}
