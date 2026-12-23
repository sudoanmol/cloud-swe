import SwiftUI

/// The background commands of a session, running first, then the ones that ended. A running command's text opens
/// its output; its Stop pill asks the server to stop it. A sleeping sandbox only confirms `stopping`.
struct BackgroundCommandsScreen: View {
    let session: Session
    let now: () -> Date

    @Environment(\.dismiss) private var dismiss
    @Environment(Navigator.self) private var navigator
    @State private var model: BackgroundCommandsModel

    init(session: Session, service: any CloudService, now: @escaping () -> Date = Date.init) {
        self.session = session
        self.now = now
        _model = State(initialValue: BackgroundCommandsModel(session: session.id, service: service))
    }

    var body: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "Background commands", showsGrabber: false) {} trailing: {
                DSGlassCircleButton(icon: .close, appearance: .muted) { dismiss() }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.sm)
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DSColor.background)
        .presentationDetents([.fraction(0.83), .large])
        .presentationDragIndicator(.visible)
        .alert("Couldn't stop the command", isPresented: Binding(isPresent: $model.failure)) {
            Button("OK", role: .cancel) {}
        } message: {
            Text((model.failure ?? .noAnswer).sentence)
        }
    }

    // MARK: List

    @ViewBuilder private var content: some View {
        let commands = BackgroundCommandLooks.shared.commands(of: session)
        if commands.isEmpty {
            DSEmptyStateView(systemImage: "terminal", title: "No background commands")
                .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            ScrollView {
                LazyVStack(alignment: .leading, spacing: DSSpacing.xxl) {
                    section("Running", commands: commands.filter(\.isOpen))
                    section("Ended", commands: commands.filter { !$0.isOpen })
                }
                .padding(.horizontal, DSSpacing.screenMargin)
                .padding(.top, DSSpacing.md)
                .padding(.bottom, DSSpacing.xxl)
            }
        }
    }

    @ViewBuilder private func section(_ title: String, commands: [BackgroundCommand]) -> some View {
        if !commands.isEmpty {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                DSSectionHeader(title, alignment: .flush)
                DSGroupedCard {
                    ForEach(commands) { command in
                        if command.id != commands.first?.id { DSSeparator() }
                        row(command)
                    }
                }
            }
        }
    }

    private func row(_ command: BackgroundCommand) -> some View {
        HStack(spacing: DSSpacing.md) {
            Button {
                navigator.open(.backgroundOutput(session.id, commandID: command.id.rawValue))
            } label: {
                label(command)
            }
            .buttonStyle(DSPressButtonStyle(.row))
            .accessibilityHint("Opens its output")

            if model.stopping.contains(command.id) {
                ProgressView()
                    .controlSize(.small)
                    .accessibilityLabel("Stopping \(command.command)")
            } else if command.state == .running(stopping: false) {
                DSPrimaryButton(title: "Stop", style: .destructiveTinted, size: .compact) {
                    Task { await model.stop(command) }
                }
                .accessibilityLabel("Stop \(command.command)")
            }
        }
        .padding(.leading, DSSpacing.lg)
        .padding(.trailing, command.isOpen ? DSSpacing.sm : DSSpacing.lg)
        .padding(.vertical, DSSpacing.md)
    }

    private func label(_ command: BackgroundCommand) -> some View {
        HStack(spacing: DSSpacing.md) {
            DSStatusDot(tone: BackgroundCommandText.look(command).dot, size: .medium)
                .accessibilityHidden(true)

            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(command.command)
                    .font(DSType.codeStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(2)
                    .multilineTextAlignment(.leading)
                Text(BackgroundCommandText.commandSubtitle(command, asleep: isAsleep, now: now()))
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .fixedSize(horizontal: false, vertical: true)
                    .multilineTextAlignment(.leading)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            if !command.isOpen {
                DSSymbol(name: "chevron.right", size: 14, weight: .medium, tint: DSColor.chevron)
                    .frame(width: 16)
            }
        }
        // The row's padding is part of the tap target.
        .contentShape(Rectangle().inset(by: -DSSpacing.md))
        .accessibilityElement(children: .combine)
    }

    private var isAsleep: Bool { session.workspace.state.known != .running }
}
