import SwiftUI

/// One labelled part of a step under its title line: code, words, or a card of rows.
struct ToolDetailSection: View {
    let section: ToolDetail.Section
    /// Opens a file at a line, by its workspace path.
    let openFile: (String, Int?) -> Void

    @Environment(\.openURL) private var openURL

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(section.label)
                .dsSectionHeaderStyle()
            content
        }
    }

    @ViewBuilder private var content: some View {
        switch section.body {
        case .code(let text):
            DSCodeBlock(text)
        case .prose(let text):
            card {
                Text(text)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineSpacing(3)
                    .textSelection(.enabled)
                    .padding(DSSpacing.lg)
            }
        case .markdown(let text):
            card {
                MarkdownView(markdown: text, style: .thought)
                    .padding(DSSpacing.lg)
            }
        case .nothing(let words):
            Text(words)
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .padding(.horizontal, DSSpacing.xs)
        case .matches(let matches):
            rows(matches) { match in
                if let path = match.path {
                    Button { openFile(path, match.line) } label: { matchRow(match) }
                        .buttonStyle(DSPressButtonStyle(.row))
                        .accessibilityHint("Opens the file")
                } else {
                    matchRow(match)
                }
            }
        case .links(let links):
            rows(links) { link in
                Button { openURL(link.url) } label: { linkRow(link) }
                    .buttonStyle(DSPressButtonStyle(.row))
                    .accessibilityElement(children: .combine)
                    .accessibilityHint("Opens in the browser")
            }
        case .fields(let fields):
            rows(fields, row: fieldRow)
        case .calls(let calls):
            card {
                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    ForEach(calls) { call in NestedCallRow(call: call) }
                }
                .padding(DSSpacing.lg)
            }
        }
    }

    private func card(@ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DSColor.surface, in: .rect(cornerRadius: DSRadius.block, style: .continuous))
    }

    /// The same row may come back twice, so rows are told apart by their place.
    private func rows<Row>(_ rows: [Row], @ViewBuilder row: @escaping (Row) -> some View) -> some View {
        card {
            ForEach(rows.indices, id: \.self) { index in
                if index > 0 {
                    DSSeparator()
                        .padding(.leading, DSSpacing.lg)
                }
                row(rows[index])
            }
        }
    }

    private func matchRow(_ match: ToolDetail.Match) -> some View {
        HStack(spacing: DSSpacing.sm) {
            Text(match.text)
                .font(DSType.codeSmall)
                .foregroundStyle(DSColor.textPrimary)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
            if match.path != nil {
                DSSymbol(name: "chevron.right", size: 13, tint: DSColor.chevron)
            }
        }
        .modifier(RowSpacing())
    }

    private func linkRow(_ link: ToolDetail.Link) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
            if let title = link.title {
                Text(title)
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(2)
            }
            // Without its scheme: `github.com/sudoanmol/bubbles`.
            Text(link.url.absoluteString.replacing(/^https?:\/\//, with: ""))
                .font(DSType.codeSmall)
                .foregroundStyle(DSColor.accentText)
                .lineLimit(1)
                .truncationMode(.middle)
            if let snippet = link.snippet {
                Text(snippet)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
                    .lineLimit(3)
                    .padding(.top, DSSpacing.lineGap)
            }
        }
        .modifier(RowSpacing())
    }

    private func fieldRow(_ field: ToolDetail.Field) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.md) {
            Text(field.label)
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
            Spacer(minLength: DSSpacing.sm)
            Text(field.value)
                .font(DSType.codeSmall)
                .foregroundStyle(DSColor.textPrimary)
                .multilineTextAlignment(.trailing)
                .textSelection(.enabled)
        }
        .modifier(RowSpacing())
        .accessibilityElement(children: .combine)
    }
}

private struct RowSpacing: ViewModifier {
    func body(content: Content) -> some View {
        content
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, DSSpacing.lg)
            .padding(.vertical, DSSpacing.md)
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Rectangle())
    }
}

/// One call a code-mode script made, with its status and time.
private struct NestedCallRow: View {
    let call: NestedCallSummary

    /// The status icon's column: an error starts past it, under the call's name.
    private static let iconWidth: CGFloat = 14

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
            HStack(spacing: DSSpacing.sm) {
                Group {
                    if call.status.known == .running {
                        ArcSpinner(size: 12)
                    } else {
                        Image(systemName: icon.symbol)
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(icon.color)
                    }
                }
                .frame(width: Self.iconWidth)
                Text(call.name)
                    .font(DSType.codeSmall)
                    .foregroundStyle(DSColor.textPrimary)
                Text(call.argumentsPreview)
                    .font(DSType.codeSmall)
                    .foregroundStyle(DSColor.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: DSSpacing.sm)
                if let milliseconds = call.durationMs {
                    Text(Self.duration(milliseconds))
                        .font(DSType.footnote)
                        .monospacedDigit()
                        .foregroundStyle(DSColor.textSecondary)
                }
            }
            if let error = call.error, !error.isEmpty {
                Text(error)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
                    .lineLimit(2)
                    .padding(.leading, Self.iconWidth + DSSpacing.sm)
            }
        }
        .accessibilityElement(children: .combine)
    }

    private var icon: (symbol: String, color: Color) {
        switch call.status.known {
        case .succeeded: ("checkmark.circle", DSColor.statusSuccess)
        case .failed: ("xmark.circle", DSColor.statusError)
        case .interrupted: ("minus.circle", DSColor.textTertiary)
        case .running, nil: ("circle", DSColor.textTertiary)
        }
    }

    private static func duration(_ milliseconds: Double) -> String {
        milliseconds < 1_000 ? "\(Int(milliseconds.rounded()))ms" : String(format: "%.1fs", milliseconds / 1_000)
    }
}
