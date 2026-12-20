import SwiftUI
import UIKit

/// One background command's output. It reads when it opens, then every couple of seconds while the command runs
/// and the screen is open, appending what the command wrote since. A pull to refresh reads at once.
struct BackgroundOutputScreen: View {
    let sessionID: SessionID
    let commandID: BackgroundCommandID
    let service: any CloudService
    let now: () -> Date

    @Environment(\.dismiss) private var dismiss
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    @State private var model: BackgroundOutputModel
    @State private var position = ScrollPosition()
    /// The newest output is on screen (or close to it).
    @State private var isAtBottom = true
    /// The view keeps to the newest line as output arrives. Only the person's own scrolling changes it: dragging away
    /// from the bottom stops following, and coming back (or Jump to latest) starts it again.
    @State private var follows = true

    init(
        sessionID: SessionID, commandID: BackgroundCommandID, service: any CloudService,
        now: @escaping () -> Date = Date.init
    ) {
        self.sessionID = sessionID
        self.commandID = commandID
        self.service = service
        self.now = now
        _model = State(initialValue: BackgroundOutputModel(session: sessionID, commandID: commandID, service: service))
    }

    /// The route carries the command's ID as its raw string.
    init(
        sessionID: SessionID, commandID: String, service: any CloudService, now: @escaping () -> Date = Date.init
    ) {
        self.init(
            sessionID: sessionID, commandID: BackgroundCommandID(commandID), service: service, now: now)
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            ScrollView {
                content
            }
            .scrollBounceBehavior(.always)
            .scrollPosition($position)
            .onScrollGeometryChange(for: Bool.self) { geometry in
                geometry.isAtBottom
            } action: { _, atBottom in
                isAtBottom = atBottom
            }
            .onScrollPhaseChange { old, new, context in
                // Only a scroll the person made decides whether to keep following, never one the output caused.
                if new == .idle, old == .interacting || old == .decelerating {
                    follows = context.geometry.isAtBottom
                }
            }
            // A running command's log keeps to its newest line while the person is there; a finished one stays where
            // it opened, at the top.
            .onChange(of: model.received) {
                if model.isRunning, follows { position.scrollTo(edge: .bottom) }
            }
            .overlay(alignment: .bottom) {
                if model.isRunning, !follows, !isAtBottom {
                    DSPrimaryButton("Jump to latest", systemImage: "arrow.down", style: .inverted, size: .compact) {
                        follows = true
                        withAnimation { position.scrollTo(edge: .bottom) }
                    }
                    .fixedSize()
                    .padding(.bottom, DSSpacing.lg)
                    .transition(.opacity)
                }
            }
            .refreshable { await model.refresh() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(DSColor.background)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .task {
            await model.load()
            // A running command opens at its newest line.
            if model.isRunning { position.scrollTo(edge: .bottom) }
        }
        // Following starts whenever the command is known to be running, so a first read that failed and a Try again
        // that worked still follow. It ends by itself when the command ends, and with the screen.
        .task(id: model.isRunning) { await model.follow() }
    }

    private var header: some View {
        DSSheetHeader(title: "Command", showsGrabber: false) {
            DSGlassCircleButton(.close, appearance: .subtle) { dismiss() }
        } trailing: {
            DSGlassCircleButton(.copy, appearance: .subtle, accessibilityLabel: "Copy output") { copy() }
                .disabled(model.command == nil)
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.sm)
    }

    @ViewBuilder private var content: some View {
        switch model.state {
        case .loading:
            ProgressView()
                .accessibilityLabel("Loading the output")
                .padding(.top, DSSpacing.emptyStateTop)
        case .failed(let failure):
            DSEmptyStateView(
                systemImage: "exclamationmark.triangle", title: "Couldn't load the output",
                message: ChatText.failure(failure), actionTitle: "Try again", action: retry
            )
            .padding(.top, DSSpacing.emptyStateTop)
        case .loaded(let loaded):
            VStack(alignment: .leading, spacing: 0) {
                commandLine(loaded.command)
                pills(loaded.command)
                    .padding(.top, DSSpacing.md)
                DSSectionHeader("Output", alignment: .flush)
                    .padding(.top, DSSpacing.sectionGap)
                    .padding(.bottom, DSSpacing.sm)
                if let failure = loaded.refreshFailure {
                    failureNotice(failure)
                        .padding(.bottom, DSSpacing.sm)
                }
                output(loaded)
            }
            .padding(.horizontal, DSSpacing.screenMargin)
            .padding(.top, DSSpacing.xl)
            .padding(.bottom, DSSpacing.xxl)
        }
    }

    private func commandLine(_ command: BackgroundCommand) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            Text("$")
                .foregroundStyle(DSColor.accent)
            Text(command.command)
                .foregroundStyle(DSColor.textPrimary)
                .fixedSize(horizontal: false, vertical: true)
        }
        .font(DSType.codeStrong)
        .frame(maxWidth: .infinity, alignment: .leading)
        .textSelection(.enabled)
    }

    private func pills(_ command: BackgroundCommand) -> some View {
        let layout =
            dynamicTypeSize.isAccessibilitySize
            ? AnyLayout(VStackLayout(alignment: .leading, spacing: DSSpacing.sm))
            : AnyLayout(HStackLayout(spacing: DSSpacing.sm))

        return layout {
            DSMetadataPill(
                SessionPanelText.statePill(command),
                systemImage: statePillIcon(command),
                tone: pillTone(command)
            )

            DSMetadataPill(SessionPanelText.duration(duration(command)))

            if let folder = SessionPanelText.workingFolder(command.cwd) {
                DSMetadataPill(folder, isMonospaced: true)
                    .lineLimit(1)
            }
        }
    }

    @ViewBuilder private func output(_ loaded: BackgroundOutputModel.Loaded) -> some View {
        if loaded.chunks.isEmpty && model.isLoading {
            ProgressView()
                .frame(maxWidth: .infinity, minHeight: 80)
                .accessibilityLabel("Loading the output")
        } else {
            // Lazy, one block per chunk of lines: a long log draws only what is on screen, and a read redraws only the
            // chunks it changed.
            LazyVStack(alignment: .leading, spacing: 0) {
                if loaded.isTrimmed {
                    note("Some earlier output isn't shown.")
                }
                if loaded.hasSkippedOutput {
                    note("Some output was skipped.")
                }

                if loaded.chunks.isEmpty {
                    Text("No output yet.")
                        .font(DSType.footnote)
                        .foregroundStyle(DSColor.textSecondary)
                } else {
                    ForEach(loaded.chunks) { chunk in
                        OutputChunk(chunk: chunk).equatable()
                    }
                }
            }
            .padding(DSSpacing.lg)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
        }
    }

    private func note(_ text: String) -> some View {
        Text(text)
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
            .padding(.bottom, DSSpacing.sm)
    }

    private func failureNotice(_ failure: ServiceError) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSBannerCard(ChatText.failure(failure), style: .compact(systemImage: "exclamationmark.triangle"))
            DSSecondaryButton("Try again", style: .outlined, action: retry)
        }
    }

    private func retry() {
        Task { await model.retry() }
    }

    private func duration(_ command: BackgroundCommand) -> TimeInterval {
        if case .exited(let exited) = command.state { return exited.endedAt.timeIntervalSince(command.startedAt) }
        return now().timeIntervalSince(command.startedAt)
    }

    private func statePillIcon(_ command: BackgroundCommand) -> String? {
        switch SessionPanelText.statePillKind(command) {
        case .success: "checkmark"
        case .error: "xmark"
        case .accent, .neutral: nil
        }
    }

    private func pillTone(_ command: BackgroundCommand) -> DSMetadataPill.Tone {
        switch SessionPanelText.statePillKind(command) {
        case .accent: .accent
        case .success: .success
        case .error: .error
        case .neutral: .neutral
        }
    }

    private func copy() {
        UIPasteboard.general.string = model.text.isEmpty ? model.command?.command : model.text
    }
}

/// One chunk of the log. It is equal to itself until a read adds to it, so SwiftUI skips every chunk but the last.
private struct OutputChunk: View, Equatable {
    let chunk: BackgroundOutputChunk

    var body: some View {
        DSCodeBlock(chunk.lines.joined(separator: "\n"), showsLineNumbers: false, showsCardBackground: false)
    }
}
