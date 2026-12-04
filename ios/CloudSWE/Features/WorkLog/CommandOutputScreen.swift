import SwiftUI
import UIKit

/// 12 Command output: the command, its folder, how it ended, how long it took and what it wrote, in JetBrains Mono.
/// A tool that returned images shows them below its output.
struct CommandOutputScreen: View {
    @Environment(Navigator.self) private var navigator

    let store: ConversationStore
    let entryID: EntryID
    let service: any CloudService
    /// The time a running command counts to. The gallery fixes it.
    let clock: () -> Date

    @State private var cache: ToolImageCache?
    @State private var copied = false
    @State private var copyTask: Task<Void, Never>?

    init(
        store: ConversationStore, entryID: EntryID, service: any CloudService,
        clock: @escaping () -> Date = Date.init
    ) {
        self.store = store
        self.entryID = entryID
        self.service = service
        self.clock = clock
        if let session = store.session {
            _cache = State(initialValue: ToolImageCache(service: service, session: session.id))
        }
    }

    var body: some View {
        Group {
            if let output = CommandOutput(entries: store.entries, id: entryID, session: store.session, now: clock()) {
                if output.isRunning {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in content(now: clock()) }
                } else {
                    content(now: clock())
                }
            } else {
                missing
            }
        }
        .background(DSColor.background.ignoresSafeArea())
        .presentationDetents([.large])
        .presentationDragIndicator(.hidden)
        .presentationBackground(DSColor.background)
        .presentationCornerRadius(DSRadius.sheet)
        .toolbar(.hidden, for: .navigationBar)
        .onAppear {
            if cache == nil, let session = store.session {
                cache = ToolImageCache(service: service, session: session.id)
            }
        }
        .onDisappear { copyTask?.cancel() }
    }

    private func content(now: Date) -> some View {
        let output = CommandOutput(entries: store.entries, id: entryID, session: store.session, now: now)
        return VStack(spacing: 0) {
            header(output)
            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    commandLine(output)
                        .padding(.top, DSSpacing.xl)
                    pills(output)
                        .padding(.top, DSSpacing.ms)
                    outputSection(output)
                        .padding(.top, DSSpacing.xxl)
                    imagesSection(output)
                }
                .padding(.horizontal, DSSpacing.contentMargin)
                .padding(.bottom, DSSpacing.xxl)
            }
            .scrollIndicators(.hidden)
        }
    }

    // MARK: Header

    private func header(_ output: CommandOutput?) -> some View {
        DSSheetHeader(title: "Command") {
            DSGlassCircleButton(.close, appearance: .subtle) { navigator.dismissSheet() }
        } trailing: {
            DSGlassCircleButton(
                copied ? .checkmark : .copy, appearance: .subtle,
                accessibilityLabel: copied ? "Copied" : "Copy output"
            ) {
                if let output { copy(output) }
            }
        }
        .padding(.horizontal, DSSpacing.contentMargin)
    }

    // MARK: Command and facts

    private func commandLine(_ output: CommandOutput?) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
            Text("$")
                .font(DSType.monoCommandLarge)
                .foregroundStyle(DSColor.accent)
                .accessibilityHidden(true)
            Text(output?.command ?? "")
                .font(DSType.monoCommandLarge)
                .foregroundStyle(DSColor.textPrimary)
                .textSelection(.enabled)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .combine)
        .accessibilityLabel("Command: \(output?.command ?? "")")
    }

    private func pills(_ output: CommandOutput?) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.xs) { pillViews(output) }
            VStack(alignment: .leading, spacing: DSSpacing.xs) { pillViews(output) }
        }
    }

    @ViewBuilder private func pillViews(_ output: CommandOutput?) -> some View {
        let exit = exitPill(output)
        DSMetadataPill(exit.label, systemImage: exit.symbol, tone: exit.tone)
        if let seconds = output?.seconds {
            DSMetadataPill(Self.duration(seconds), tone: .neutral)
        }
        if let cwd = output?.cwd {
            DSMetadataPill(cwd, tone: .neutral, isMonospaced: true)
        }
    }

    private func exitPill(
        _ output: CommandOutput?
    ) -> (label: String, symbol: String?, tone: DSMetadataPill.Tone) {
        guard let output else { return ("Command", nil, .neutral) }
        switch output.exit {
        case .succeeded(let code):
            return (output.exitLabel, (code ?? 0) == 0 ? "checkmark" : "xmark", (code ?? 0) == 0 ? .success : .error)
        case .failed:
            return (output.exitLabel, "xmark", .error)
        case .running:
            return (output.exitLabel, nil, .neutral)
        case .pending:
            return (output.exitLabel, nil, .neutral)
        case .interrupted, .uncertain, .unavailable, .unknown:
            return (output.exitLabel, nil, .neutral)
        }
    }

    // MARK: Output

    private func outputSection(_ output: CommandOutput?) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text("Output")
                .dsSectionHeaderStyle()
                .padding(.horizontal, DSSpacing.xxs)
            if let note = output?.note {
                DSBannerCard(note, style: .error(systemImage: "exclamationmark.circle"))
            }
            if let text = output?.output, !text.isEmpty {
                DSCodeBlock(text)
            } else if output?.note == nil {
                Text("No output")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .padding(.horizontal, DSSpacing.xxs)
            }
        }
    }

    @ViewBuilder private func imagesSection(_ output: CommandOutput?) -> some View {
        if let images = output?.images, !images.isEmpty {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                Text("Images")
                    .dsSectionHeaderStyle()
                    .padding(.horizontal, DSSpacing.xxs)
                ForEach(images, id: \.attachmentId) { ref in
                    ToolImageView(ref: ref, cache: cache)
                }
            }
            .padding(.top, DSSpacing.xxl)
        }
    }

    private var missing: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "Command") {
                DSGlassCircleButton(.close, appearance: .subtle) { navigator.dismissSheet() }
            } trailing: {
                EmptyView()
            }
            .padding(.horizontal, DSSpacing.contentMargin)
            DSEmptyStateView(
                systemImage: "terminal", title: "This command isn't here", actionTitle: "Close",
                action: { navigator.dismissSheet() })
            .frame(maxHeight: .infinity)
        }
    }

    // MARK: Actions

    private func copy(_ output: CommandOutput) {
        let text = output.output?.isEmpty == false ? output.output : output.command
        UIPasteboard.general.string = text
        copied = true
        copyTask?.cancel()
        copyTask = Task {
            try? await Task.sleep(for: .seconds(1.5))
            if !Task.isCancelled { copied = false }
        }
    }

    private static func duration(_ seconds: Double) -> String {
        String(format: "%.1f s", max(0, seconds))
    }
}

/// One image a tool returned: its placeholder keeps the row's height steady until the bytes arrive.
private struct ToolImageView: View {
    let ref: ImageRef
    let cache: ToolImageCache?

    @State private var image: UIImage?
    @State private var failed = false

    var body: some View {
        Group {
            if let image {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFit()
            } else if failed {
                VStack(spacing: DSSpacing.xs) {
                    Image(systemName: "photo.badge.exclamationmark")
                        .font(.system(size: 22, weight: .regular))
                        .accessibilityHidden(true)
                    Text("Couldn't load this image")
                        .font(DSType.footnote)
                }
                .foregroundStyle(DSColor.textSecondary)
                .frame(maxWidth: .infinity)
                .aspectRatio(16.0 / 9.0, contentMode: .fit)
                .background(DSColor.surfaceSubtle, in: RoundedRectangle(cornerRadius: DSRadius.xl))
            } else {
                RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous)
                    .fill(DSColor.surfaceSubtle)
                    .aspectRatio(16.0 / 9.0, contentMode: .fit)
                    .overlay { ProgressView() }
            }
        }
        .clipShape(RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous)
                .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
        }
        .accessibilityLabel("Image the tool returned")
        .task(id: ref.attachmentId) {
            guard let cache else { return }
            do {
                image = try await cache.image(ref)
            } catch is CancellationError {
            } catch {
                failed = true
            }
        }
    }
}
