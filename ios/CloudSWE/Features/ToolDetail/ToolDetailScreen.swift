import SwiftUI
import UIKit

/// A step's detail, made for its kind of tool, in the command output sheet's frame: the sheet, close and copy, a title
/// line, a row of pills, then the step's own sections. A read, write or edit shows its file or diff in the code viewer;
/// the rest scroll. Everything comes from the entry: only "Open in Files" and a result that names a file read the
/// sandbox.
struct ToolDetailScreen: View {
    @Environment(Navigator.self) private var navigator

    let store: ConversationStore
    let entryID: EntryID
    let service: any CloudService
    /// The time a running step counts to. The gallery fixes it.
    let clock: () -> Date

    @State private var cache: ToolImageCache?

    init(
        store: ConversationStore, entryID: EntryID, service: any CloudService,
        clock: @escaping () -> Date = Date.init
    ) {
        self.store = store
        self.entryID = entryID
        self.service = service
        self.clock = clock
    }

    var body: some View {
        Group {
            if let detail = ToolDetail(entries: store.entries, live: store.live, id: entryID, session: store.session) {
                // Redrawn only when the step's own detail changes, not for every event of the chat under the sheet.
                ToolDetailSheetContent(detail: detail, session: store.session, cache: cache, clock: clock)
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
        .onAppear {
            CodeViewerPool.shared.prepare()
            if cache == nil, let session = store.session {
                cache = ToolImageCache(service: service, session: session.id)
            }
        }
    }

    // MARK: Missing

    private var missing: some View {
        VStack(spacing: 0) {
            DSSheetHeader(title: "Step") {
                DSGlassCircleButton(.close, appearance: .subtle) { navigator.dismissSheet() }
            } trailing: {
                EmptyView()
            }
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
    let session: Session?
    let cache: ToolImageCache?
    let clock: () -> Date

    @State private var copied = false
    @State private var copyTask: Task<Void, Never>?
    @State private var collapsed: Set<String> = []
    /// The code viewer's payload, encoded off the main actor for the viewer it was made for.
    @State private var encoded: (viewer: ToolDetailViewer, payload: String?)?

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.detail == rhs.detail && lhs.session == rhs.session && lhs.cache === rhs.cache
    }

    var body: some View {
        VStack(spacing: 0) {
            header
            if let viewer = detail.viewer {
                VStack(alignment: .leading, spacing: 0) {
                    facts
                        .padding(.horizontal, DSSpacing.screenMargin)
                    viewerSection(viewer)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        facts
                        ToolDetailSections(detail: detail, actions: actions)
                            .padding(.top, DSSpacing.xxl)
                        imagesSection
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                    .padding(.bottom, DSSpacing.xxl)
                }
                .scrollIndicators(.hidden)
            }
        }
        .onDisappear { copyTask?.cancel() }
    }

    // MARK: Header

    private var header: some View {
        DSSheetHeader(title: detail.sheetTitle) {
            DSGlassCircleButton(.close, appearance: .subtle) { navigator.dismissSheet() }
        } trailing: {
            DSGlassCircleButton(
                copied ? .checkmark : .copy, appearance: .subtle,
                accessibilityLabel: copied ? "Copied" : "Copy"
            ) {
                copy(detail.copyText)
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    // MARK: Title line and pills

    private var facts: some View {
        VStack(alignment: .leading, spacing: 0) {
            if let headline = detail.content.headline {
                headlineView(headline)
                    .padding(.top, DSSpacing.xl)
            }
            pills
                .padding(.top, detail.content.headline == nil ? DSSpacing.xl : DSSpacing.md)
        }
    }

    @ViewBuilder private func headlineView(_ headline: String) -> some View {
        if case .webFetch(let urls, _) = detail.content, let url = urls.first {
            Button { openURL(url) } label: {
                Text(headline)
                    .font(DSType.codeStrong)
                    .foregroundStyle(DSColor.accentText)
                    .multilineTextAlignment(.leading)
                    .frame(maxWidth: .infinity, alignment: .leading)
            }
            .buttonStyle(.plain)
            .accessibilityHint("Opens in the browser")
        } else {
            HStack(alignment: .firstTextBaseline, spacing: DSSpacing.sm) {
                if detail.kind == .command {
                    Text("$")
                        .font(DSType.codeStrong)
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
                Text(headline)
                    .font(Self.isProse(detail.content) ? DSType.body : DSType.codeStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(detail.sheetTitle): \(headline)")
        }
    }

    private var pills: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.sm) { pillViews }
            VStack(alignment: .leading, spacing: DSSpacing.sm) { pillViews }
        }
    }

    @ViewBuilder private var pillViews: some View {
        let status = statusPill
        DSMetadataPill(detail.statusLabel, systemImage: status.symbol, tone: status.tone)
        if detail.isRunning {
            TimelineView(.periodic(from: .now, by: 1)) { _ in secondsPill }
        } else {
            secondsPill
        }
        switch detail.content {
        case .command(_, let cwd, _):
            if let cwd { DSMetadataPill(cwd, tone: .neutral, isMonospaced: true) }
        case .read(_, _, let lines, _):
            if let lines {
                DSMetadataPill(
                    lines.count == 1 ? "Line \(lines.lowerBound)" : "Lines \(lines.lowerBound)–\(lines.upperBound)",
                    tone: .neutral)
            }
        case .search(_, let results):
            DSMetadataPill(Self.count(results.count, "result"), tone: .neutral)
        case .webSearch(_, let results, _):
            if !results.isEmpty { DSMetadataPill(Self.count(results.count, "result"), tone: .neutral) }
        case .webFetch(let urls, _):
            if urls.count > 1 { DSMetadataPill(Self.count(urls.count, "page"), tone: .neutral) }
        case .script(_, let calls, _):
            if !calls.isEmpty { DSMetadataPill(Self.count(calls.count, "call"), tone: .neutral) }
        case .edit, .write, .fields, .environment, .other:
            EmptyView()
        }
    }

    @ViewBuilder private var secondsPill: some View {
        if let seconds = detail.seconds(at: clock()) {
            DSMetadataPill(String(format: "%.1f s", max(0, seconds)), tone: .neutral)
        }
    }

    private var statusPill: (symbol: String?, tone: DSMetadataPill.Tone) {
        switch detail.status {
        case .succeeded(let code):
            (code ?? 0) == 0 ? ("checkmark", .success) : ("xmark", .error)
        case .failed:
            ("xmark", .error)
        case .running, .pending, .interrupted, .uncertain, .unavailable, .unknown:
            (nil, .neutral)
        }
    }

    // MARK: The code viewer

    private func viewerSection(_ viewer: ToolDetailViewer) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack {
                Text(viewer.label)
                    .dsSectionHeaderStyle()
                Spacer(minLength: DSSpacing.sm)
                if let path = detail.content.workspacePath, session != nil {
                    Button("Open in Files") { actions.openWorkspaceFile(path, detail.openLine) }
                        .font(DSType.footnoteStrong)
                        .foregroundStyle(DSColor.accentText)
                        .frame(minHeight: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
            }
            .padding(.horizontal, DSSpacing.xs)
            .frame(minHeight: DSSize.minTapTarget)
            if let note = detail.note {
                DSBannerCard(note, style: .error(systemImage: "exclamationmark.circle"))
            }
            Group {
                let payload = encoded?.viewer == viewer ? encoded?.payload : nil
                switch viewer {
                case .file(let path, _, _):
                    CodeFileView(payload: payload, language: CodeLanguage.forPath(path)?.id)
                case .diff:
                    CodeDiffView(payload: payload, collapsed: $collapsed)
                }
            }
            .task(id: viewer) { encoded = (viewer, await viewer.payload()) }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                    .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
            }
        }
        .padding(.top, DSSpacing.lg)
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.bottom, DSSpacing.lg)
    }

    // MARK: Images

    @ViewBuilder private var imagesSection: some View {
        if !detail.images.isEmpty {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                Text("Images")
                    .dsSectionHeaderStyle()
                ForEach(detail.images, id: \.attachmentId) { ref in
                    ToolImageView(ref: ref, cache: cache)
                }
            }
            .padding(.top, DSSpacing.xxl)
        }
    }

    // MARK: Actions

    private var actions: ToolDetailActions {
        ToolDetailActions(
            openFile: { path, line in
                guard let session, let workspace = WorkspacePaths(session: session).resolve(path) else {
                    return
                }
                navigator.open(.fileView(session.id, path: workspace, line: line))
            },
            openWorkspaceFile: { path, line in
                guard let session else { return }
                navigator.open(.fileView(session.id, path: path, line: line))
            },
            openLink: { url in openURL(url) })
    }

    private func copy(_ text: String) {
        UIPasteboard.general.string = text
        copied = true
        copyTask?.cancel()
        copyTask = Task {
            try? await Task.sleep(for: .seconds(1.5))
            if !Task.isCancelled { copied = false }
        }
    }

    /// A web search's query is words, so its headline is in the text font; every other headline is code.
    private static func isProse(_ content: ToolDetailContent) -> Bool {
        if case .webSearch = content { true } else { false }
    }

    private static func count(_ count: Int, _ noun: String) -> String {
        count == 1 ? "1 \(noun)" : "\(count) \(noun)s"
    }
}

/// What a section can ask the screen to do.
struct ToolDetailActions {
    /// Opens a file a step's output named, as the tool wrote its path, at a line when it has one.
    var openFile: (String, Int?) -> Void
    /// Opens a file by its workspace path, already worked out (`WorkspacePaths`).
    var openWorkspaceFile: (String, Int?) -> Void
    var openLink: (URL) -> Void
}

/// A step whose content is a file or a diff, drawn by the code viewer.
nonisolated extension ToolDetail {
    /// The code viewer this step opens in. A step that returned images has none: an image read's text is empty, and
    /// the viewer would show that empty file in place of the image.
    var viewer: ToolDetailViewer? { images.isEmpty ? ToolDetailViewer(content) : nil }
}

nonisolated enum ToolDetailViewer: Hashable, Sendable {
    case file(path: String, text: String, label: String)
    case diff(CodeDiffFile)

    init?(_ content: ToolDetailContent) {
        switch content {
        case .read(let path, let text?, _, _):
            self = .file(path: path, text: text, label: "Contents")
        case .write(let path, let text?, _):
            self = .file(path: path, text: text, label: "Written")
        case .edit(let path, let patch?, let added, let removed, _):
            self = .diff(
                CodeDiffFile(
                    path: path, oldPath: nil, status: "modified", added: added, removed: removed, binary: false,
                    patch: patch, patchTruncated: false))
        default:
            return nil
        }
    }

    /// What the code viewer reads, encoded off the main actor. Nil when it did not encode.
    func payload() async -> String? {
        switch self {
        case .file(let path, let text, _):
            try? await CodeViewerPayload.file(path: path, text: text, highlight: nil)
        case .diff(let file):
            try? await CodeViewerPayload.diff([file], footer: nil, strings: .standard)
        }
    }

    var label: String {
        switch self {
        case .file(_, _, let label): label
        case .diff: "Change"
        }
    }
}
