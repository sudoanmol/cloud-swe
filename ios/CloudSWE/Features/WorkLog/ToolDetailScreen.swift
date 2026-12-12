import SwiftUI
import UIKit

/// A step's detail, made for its kind of tool, in the command output sheet's frame: the sheet, close and copy, a title
/// line, a row of pills, then the step's own sections. A read, write or edit shows its file or diff in the code viewer;
/// the rest scroll. Everything comes from the entry: only "Open in Files" and a result that names a file read the
/// sandbox.
struct ToolDetailScreen: View {
    @Environment(Navigator.self) private var navigator
    @Environment(\.openURL) private var openURL

    let store: ConversationStore
    let entryID: EntryID
    let service: any CloudService
    /// The time a running step counts to. The gallery fixes it.
    let clock: () -> Date

    @State private var cache: ToolImageCache?
    @State private var copied = false
    @State private var copyTask: Task<Void, Never>?
    @State private var collapsed: Set<String> = []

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
            if let detail = detail(now: clock()) {
                if detail.isRunning {
                    TimelineView(.periodic(from: .now, by: 1)) { _ in
                        if let detail = self.detail(now: clock()) { content(detail) }
                    }
                } else {
                    content(detail)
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

    private func detail(now: Date) -> ToolDetail? {
        ToolDetail(entries: store.entries, live: store.live, id: entryID, session: store.session, now: now)
    }

    @ViewBuilder private func content(_ detail: ToolDetail) -> some View {
        VStack(spacing: 0) {
            header(detail)
            if let viewer = ToolDetailViewer(detail.content) {
                VStack(alignment: .leading, spacing: 0) {
                    facts(detail)
                        .padding(.horizontal, DSSpacing.contentMargin)
                    viewerSection(detail, viewer)
                }
            } else {
                ScrollView {
                    VStack(alignment: .leading, spacing: 0) {
                        facts(detail)
                        ToolDetailSections(detail: detail, actions: actions)
                            .padding(.top, DSSpacing.xxl)
                        imagesSection(detail)
                    }
                    .padding(.horizontal, DSSpacing.contentMargin)
                    .padding(.bottom, DSSpacing.xxl)
                }
                .scrollIndicators(.hidden)
            }
        }
    }

    // MARK: Header

    private func header(_ detail: ToolDetail) -> some View {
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
        .padding(.horizontal, DSSpacing.contentMargin)
    }

    // MARK: Title line and pills

    private func facts(_ detail: ToolDetail) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            if let headline = detail.content.headline {
                headlineView(detail, headline)
                    .padding(.top, DSSpacing.xl)
            }
            pills(detail)
                .padding(.top, detail.content.headline == nil ? DSSpacing.xl : DSSpacing.ms)
        }
    }

    @ViewBuilder private func headlineView(_ detail: ToolDetail, _ headline: String) -> some View {
        if case .webFetch(let urls, _) = detail.content, let url = urls.first {
            Button { openURL(url) } label: {
                Text(headline)
                    .font(DSType.monoCommandLarge)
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
                        .font(DSType.monoCommandLarge)
                        .foregroundStyle(DSColor.accent)
                        .accessibilityHidden(true)
                }
                Text(headline)
                    .font(Self.isProse(detail.content) ? DSType.bodyMedium : DSType.monoCommandLarge)
                    .foregroundStyle(DSColor.textPrimary)
                    .textSelection(.enabled)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .accessibilityElement(children: .combine)
            .accessibilityLabel("\(detail.sheetTitle): \(headline)")
        }
    }

    private func pills(_ detail: ToolDetail) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.xs) { pillViews(detail) }
            VStack(alignment: .leading, spacing: DSSpacing.xs) { pillViews(detail) }
        }
    }

    @ViewBuilder private func pillViews(_ detail: ToolDetail) -> some View {
        let status = statusPill(detail)
        DSMetadataPill(detail.statusLabel, systemImage: status.symbol, tone: status.tone)
        if let seconds = detail.seconds {
            DSMetadataPill(String(format: "%.1f s", max(0, seconds)), tone: .neutral)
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

    private func statusPill(_ detail: ToolDetail) -> (symbol: String?, tone: DSMetadataPill.Tone) {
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

    private func viewerSection(_ detail: ToolDetail, _ viewer: ToolDetailViewer) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            HStack {
                Text(viewer.label)
                    .dsSectionHeaderStyle()
                Spacer(minLength: DSSpacing.sm)
                if let path = detail.content.workspacePath, store.session != nil {
                    Button("Open in Files") { actions.openWorkspaceFile(path, detail.openLine) }
                        .font(DSType.footnoteSemibold)
                        .foregroundStyle(DSColor.accentText)
                        .frame(minHeight: DSSize.minTapTarget)
                        .contentShape(Rectangle())
                }
            }
            .padding(.horizontal, DSSpacing.xxs)
            .frame(minHeight: DSSize.minTapTarget)
            if let note = detail.note {
                DSBannerCard(note, style: .error(systemImage: "exclamationmark.circle"))
            }
            Group {
                switch viewer {
                case .file(let path, let text, _):
                    CodeFileView(path: path, text: text)
                case .diff(let file):
                    CodeDiffView(files: [file], collapsed: $collapsed)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .clipShape(RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous)
                    .strokeBorder(DSColor.separator, lineWidth: DSSize.hairline)
            }
        }
        .padding(.top, DSSpacing.lg)
        .padding(.horizontal, DSSpacing.contentMargin)
        .padding(.bottom, DSSpacing.lg)
    }

    // MARK: Images

    @ViewBuilder private func imagesSection(_ detail: ToolDetail) -> some View {
        if !detail.images.isEmpty {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                Text("Images")
                    .dsSectionHeaderStyle()
                    .padding(.horizontal, DSSpacing.xxs)
                ForEach(detail.images, id: \.attachmentId) { ref in
                    ToolImageView(ref: ref, cache: cache)
                }
            }
            .padding(.top, DSSpacing.xxl)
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
            .padding(.horizontal, DSSpacing.contentMargin)
            DSEmptyStateView(
                systemImage: "list.bullet.rectangle", title: "This step isn't here", actionTitle: "Close",
                action: { navigator.dismissSheet() })
            .frame(maxHeight: .infinity)
        }
    }

    // MARK: Actions

    private var actions: ToolDetailActions {
        ToolDetailActions(
            openFile: { path, line in
                guard let session = store.session, let workspace = WorkspacePaths(session: session).resolve(path) else {
                    return
                }
                navigator.open(.fileView(session.id, path: workspace, line: line))
            },
            openWorkspaceFile: { path, line in
                guard let session = store.session else { return }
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

    var label: String {
        switch self {
        case .file(_, _, let label): label
        case .diff: "Change"
        }
    }
}
