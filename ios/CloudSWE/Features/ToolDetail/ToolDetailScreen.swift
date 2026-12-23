import SwiftUI
import UIKit

/// A step's detail in a sheet: a title line, a row of pills, then the step's own sections. A read, write or edit shows
/// its file or diff in the code viewer; the rest scroll. Everything comes from the entry: only "Open in Files" and a
/// result that names a file read the sandbox.
struct ToolDetailScreen: View {
    @Environment(Navigator.self) private var navigator

    let store: ConversationStore
    let entryID: EntryID
    /// The time a running step counts to. The gallery fixes it.
    let clock: () -> Date

    @State private var cache: ToolImageCache?

    init(
        store: ConversationStore, entryID: EntryID, service: any CloudService,
        clock: @escaping () -> Date = Date.init
    ) {
        self.store = store
        self.entryID = entryID
        self.clock = clock
        _cache = State(initialValue: store.session.map { ToolImageCache(service: service, session: $0.id) })
    }

    var body: some View {
        Group {
            if let detail = ToolDetail(entries: store.entries, live: store.live, id: entryID, session: store.session) {
                // Redrawn only when the step's own detail changes, not for every event of the chat under the sheet.
                ToolDetailSheetContent(detail: detail, session: store.session?.id, cache: cache, clock: clock)
                    .equatable()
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
        .onAppear { CodeViewerPool.shared.prepare() }
    }

    private var missing: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "Step") {
                DSGlassCircleButton(icon: .close, appearance: .subtle) { navigator.dismissSheet() }
            } trailing: {}
            .padding(.horizontal, DSSpacing.screenMargin)
            DSEmptyStateView(
                systemImage: "list.bullet.rectangle", title: "This step isn't here", actionTitle: "Close",
                action: { navigator.dismissSheet() })
            .frame(maxHeight: .infinity)
        }
    }
}

/// The sheet's content for one step's detail. Equal details draw the same, so SwiftUI skips this while the chat under
/// the sheet streams; only the seconds pill of a running step follows the clock.
private struct ToolDetailSheetContent: View, Equatable {
    @Environment(Navigator.self) private var navigator
    @Environment(\.openURL) private var openURL

    let detail: ToolDetail
    let session: SessionID?
    let cache: ToolImageCache?
    let clock: () -> Date

    @State private var copies = 0
    @State private var showsCopied = false
    @State private var collapsed: Set<String> = []
    /// The code viewer's payload, encoded off the main actor for the viewer it was made for.
    @State private var encoded: (viewer: ToolDetail.Viewer, payload: String?)?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.detail == rhs.detail && lhs.session == rhs.session
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if let viewer = detail.viewer {
                facts
                    .padding(.horizontal, DSSpacing.screenMargin)
                viewerSection(viewer)
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: DSSpacing.xxl) {
                        facts
                        note
                        ForEach(detail.sections, id: \.label) { section in
                            ToolDetailSection(section: section, openFile: openFile)
                        }
                        images
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.bottom, DSSpacing.xxl)
                }
                .scrollIndicators(.hidden)
            }
        }
    }

    private var header: some View {
        DSSheetHeader(title: detail.title) {
            DSGlassCircleButton(icon: .close, appearance: .subtle) { navigator.dismissSheet() }
        } trailing: {
            DSGlassCircleButton(
                icon: showsCopied ? .checkmark : .copy, appearance: .subtle,
                accessibilityLabel: showsCopied ? "Copied" : "Copy"
            ) {
                UIPasteboard.general.string = detail.copyText
                copies += 1
            }
            .task(id: copies) {
                guard copies > 0 else { return }
                showsCopied = true
                try? await Task.sleep(for: .seconds(1.5))
                showsCopied = false
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    // MARK: Title line and pills

    private var facts: some View {
        VStack(alignment: .leading, spacing: DSSpacing.md) {
            if let headline = detail.headline { headlineView(headline) }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: DSSpacing.sm) { pills }
                VStack(alignment: .leading, spacing: DSSpacing.sm) { pills }
            }
        }
        .padding(.top, DSSpacing.xl)
    }

    @ViewBuilder private func headlineView(_ headline: ToolDetail.Headline) -> some View {
        if case .link(let url) = headline.style {
            Button { openURL(url) } label: {
                Text(headline.text)
                    .font(DSType.codeStrong)
                    .foregroundStyle(DSColor.accentText)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens in the browser")
        } else {
            HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                if headline.style == .shell {
                    Text("$")
                        .font(DSType.codeStrong)
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
                Text(headline.text)
                    .font(headline.style == .prose ? DSType.body : DSType.codeStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(detail.title): \(headline.text)")
        }
    }

    @ViewBuilder private var pills: some View {
        let status = detail.status
        DSMetadataPill(text: status.word, systemImage: status.symbol, tone: status.tone)
        if detail.isRunning {
            TimelineView(.periodic(from: .now, by: 1)) { _ in secondsPill }
        } else {
            secondsPill
        }
        if let tag = detail.tag { DSMetadataPill(text: tag.text, isMonospaced: tag.isCode) }
    }

    @ViewBuilder private var secondsPill: some View {
        if let seconds = detail.seconds(at: clock()) {
            DSMetadataPill(text: String(format: "%.1f s", seconds))
        }
    }

    // MARK: Content

    @ViewBuilder private var note: some View {
        if let note = detail.note {
            DSBannerCard(title: note, style: .error(systemImage: "exclamationmark.circle"))
        }
    }

    @ViewBuilder private var images: some View {
        if !detail.images.isEmpty {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                Text("Images")
                    .dsSectionHeaderStyle()
                ForEach(detail.images, id: \.attachmentId) { ref in
                    ToolImageView(ref: ref, cache: cache)
                }
            }
        }
    }

    private func viewerSection(_ viewer: ToolDetail.Viewer) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack {
                Text(viewer.label)
                    .dsSectionHeaderStyle()
                Spacer(minLength: DSSpacing.sm)
                if let path = detail.workspacePath, session != nil {
                    Button("Open in Files") { openFile(path, detail.openLine) }
                        .font(DSType.footnoteStrong)
                        .foregroundStyle(DSColor.accentText)
                        .frame(minHeight: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
            }
            .padding(.horizontal, DSSpacing.xs)
            .frame(minHeight: DSSize.minTapTarget)
            note
            codeViewer(viewer)
                .task(id: viewer) { encoded = (viewer, await viewer.payload()) }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .clipShape(.rect(cornerRadius: DSRadius.block, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                        .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
                }
        }
        .padding(.vertical, DSSpacing.lg)
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    @ViewBuilder private func codeViewer(_ viewer: ToolDetail.Viewer) -> some View {
        let payload = encoded?.viewer == viewer ? encoded?.payload : nil
        switch viewer {
        case .file(let path, _, _):
            CodeViewer(content: payload.map(CodeViewerContent.file), path: path)
        case .diff:
            CodeViewer(
                content: payload.map { .diff(payload: $0, collapsed: collapsed) },
                onToggle: { collapsed.formSymmetricDifference([$0]) })
        }
    }

    /// - Parameter path: a workspace path (`WorkspacePaths`).
    private func openFile(_ path: String, _ line: Int?) {
        guard let session else { return }
        navigator.open(.fileView(session, path: path, line: line))
    }
}
