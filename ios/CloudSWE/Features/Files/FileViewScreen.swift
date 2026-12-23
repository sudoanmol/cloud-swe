import SwiftUI
import UIKit

/// File view: one file of the sandbox, read only, in the code viewer. Opened from a reply's file link it marks the
/// linked lines and scrolls to them. A file that isn't text or is over the server's limit shows why instead.
///
/// The file is read once on open: a read wakes a sleeping sandbox, which costs money. `workspace` is the session's
/// sandbox state as the app last heard it, for "Waking the sandbox…" while the read is on its way.
struct FileViewScreen: View {
    let path: String
    let lines: ClosedRange<Int>?
    let workspace: Workspace.State?

    @State private var file: SandboxRead<ShownFile>
    @State private var wrap: Bool
    @State private var copies = 0
    @State private var showsCopied = false

    init(
        service: any CloudService, session: SessionID, path: String, lines: ClosedRange<Int>? = nil,
        workspace: Workspace.State?, wrap: Bool = false
    ) {
        self.path = path
        self.lines = lines
        self.workspace = workspace
        _wrap = State(initialValue: wrap)
        _file = State(initialValue: SandboxRead {
            let content = try await service.fileContent(in: session, path: path)
            CodeViewerLog.mark("file read")
            return await ShownFile(content, highlight: lines)
        })
    }

    var body: some View {
        VStack(spacing: 0) {
            if isText { controls }
            content
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
        .background(DSColor.background)
        .navigationTitle((path as NSString).lastPathComponent)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .toolbar {
            ToolbarSpacer(.fixed, placement: .topBarLeading)
            ToolbarItem(placement: .topBarLeading) {
                FileTitle(path: path)
            }
        }
        .onAppear { CodeViewerPool.shared.prepare(path: path) }
        .task { if file.value == nil { await file.load() } }
        .sensoryFeedback(.success, trigger: copies)
        .task(id: copies) {
            guard copies > 0 else { return }
            showsCopied = true
            try? await Task.sleep(for: .seconds(1.5))
            showsCopied = false
        }
    }

    // MARK: The chips

    /// One row of chips, or the range on its own row over the buttons when the text is too large for one.
    private var controls: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: DSSpacing.sm) {
                linesChip
                Spacer(minLength: 0)
                buttons
            }
            VStack(alignment: .leading, spacing: DSSpacing.xs) {
                linesChip
                HStack(spacing: DSSpacing.sm) { buttons }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .dynamicTypeSize(...DynamicTypeSize.accessibility2)
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.sm)
        .padding(.bottom, DSSpacing.xs)
    }

    @ViewBuilder private var linesChip: some View {
        if let lines {
            DSMetadataPill(text: FileViewText.lines(lines), tone: .accent)
                .frame(minHeight: DSSize.controlCompact)
                .fixedSize()
        }
    }

    @ViewBuilder private var buttons: some View {
        WrapChip(isOn: wrap) { wrap.toggle() }
            .fixedSize()
        DSSecondaryButton(title: showsCopied ? "Copied" : "Copy path", style: .surface) {
            UIPasteboard.general.string = path
            copies += 1
        }
        .fixedSize()
    }

    // MARK: The file

    @ViewBuilder private var content: some View {
        if let shown = file.value {
            Group {
                switch shown.content.kind {
                case .text:
                    CodeViewer(
                        content: shown.payload.map(CodeViewerContent.file), loadingLabel: "Loading the file",
                        wrap: wrap)
                case .binary:
                    DSEmptyStateView(
                        systemImage: "doc.richtext", title: "This file isn't text",
                        message: FileViewText.size(shown.content.size))
                case .tooLarge(let limit):
                    DSEmptyStateView(
                        systemImage: "doc.badge.ellipsis", title: "This file is too large to show",
                        message: FileViewText.tooLarge(size: shown.content.size, limit: limit))
                case .unknown:
                    DSEmptyStateView(systemImage: "doc", title: "This file can't be shown here")
                }
            }
            .frame(maxHeight: .infinity)
        } else if let state = file.state(workspace: workspace) {
            SandboxStateView(
                state: state, failureTitle: "Couldn't open this file", missingTitle: "This file isn't in the sandbox",
                retry: file.load)
            .padding(.bottom, DSSpacing.sectionGap)
        }
    }

    private var isText: Bool {
        if case .text = file.value?.content.kind { true } else { false }
    }
}

/// A file as the screen shows it: the server's answer, and for text the code viewer's payload, encoded once per read
/// and off the main actor, so "Wrap" and "Copy path" redraw the screen without encoding the file again.
nonisolated struct ShownFile: Sendable {
    let content: FileContent
    /// Nil for a file that isn't text, or one that did not encode, which leaves the viewer empty.
    let payload: String?

    init(_ content: FileContent, highlight: ClosedRange<Int>?) async {
        self.content = content
        if case .text(let text) = content.kind {
            payload = try? await CodeViewerPayload.file(path: content.path, text: text, highlight: highlight)
        } else {
            payload = nil
        }
    }
}

/// Wrap, drawn as a white chip, which turns accent while long lines wrap.
private struct WrapChip: View {
    let isOn: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Text("Wrap")
                .font(DSType.footnoteStrong)
                .foregroundStyle(isOn ? DSColor.accentText : DSColor.textPrimary)
                .modifier(ChipShape(fill: isOn ? DSColor.accentSoft : DSColor.surface))
        }
        .buttonStyle(DSPressButtonStyle())
        .accessibilityAddTraits(isOn ? .isSelected : [])
    }
}

/// The file's name over the folder it is in, in the navigation bar.
private struct FileTitle: View {
    let path: String

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text((path as NSString).lastPathComponent)
                .font(DSType.codeStrong)
                .foregroundStyle(DSColor.textPrimary)
            let folder = (path as NSString).deletingLastPathComponent
            if !folder.isEmpty {
                Text(folder)
                    .font(DSType.codeSmall)
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
        .lineLimit(1)
        .fixedSize()
        .padding(.horizontal, DSSpacing.sm)
        .dynamicTypeSize(...DynamicTypeSize.xxxLarge)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
    }
}

nonisolated enum FileViewText {
    /// "Lines 42–46", or "Line 42".
    static func lines(_ lines: ClosedRange<Int>) -> String {
        lines.count == 1 ? "Line \(lines.lowerBound)" : "Lines \(lines.lowerBound)–\(lines.upperBound)"
    }

    /// "214 KB", in the binary units the server's limit is set in.
    static func size(_ bytes: Int) -> String {
        ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .binary)
    }

    /// "38 MB. The app shows text files up to 1 MB."
    static func tooLarge(size bytes: Int, limit: Int) -> String {
        "\(size(bytes)). The app shows text files up to \(size(limit))."
    }
}
