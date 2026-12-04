import SwiftUI

/// The sections under a step's title line, one layout per kind of tool: a section label, then a content card.
struct ToolDetailSections: View {
    let detail: ToolDetail
    let actions: ToolDetailActions

    var body: some View {
        VStack(alignment: .leading, spacing: DSSpacing.xxl) {
            if let note = detail.note {
                DSBannerCard(note, style: .error(systemImage: "exclamationmark.circle"))
            }
            sections
        }
    }

    @ViewBuilder private var sections: some View {
        switch detail.content {
        case .command(_, _, let output):
            section("Output") { codeOrNothing(output, empty: "No output") }
        case .read(_, let text, _, _):
            if detail.note == nil, detail.images.isEmpty {
                section("Contents") { codeOrNothing(text, empty: "No output") }
            }
        case .write(_, let text, _):
            if detail.note == nil { section("Written") { codeOrNothing(text, empty: "No content") } }
        case .edit:
            EmptyView()
        case .search(_, let results):
            section("Results") {
                if results.isEmpty { nothing("No results") } else { searchResults(results) }
            }
        case .webSearch(_, let results, let output):
            section("Results") {
                if !results.isEmpty {
                    webResults(results)
                } else if let output {
                    prose(output)
                } else {
                    nothing("No results")
                }
            }
        case .webFetch(let urls, let output):
            if urls.count > 1 { section("Pages") { links(urls) } }
            section("Text") { if let output { prose(output) } else { nothing("No output") } }
        case .script(let code, let calls, let result):
            if let code { section("Script") { DSCodeBlock(code) } }
            if !calls.isEmpty {
                section("Calls") {
                    VStack(alignment: .leading, spacing: DSSpacing.sm) {
                        ForEach(calls) { call in NestedCallRow(call: call) }
                    }
                    .padding(DSSpacing.lg)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
                }
            }
            section("Result") { codeOrNothing(result, empty: detail.isRunning ? "Not finished" : "No output") }
        case .fields(_, let fields, let output):
            if !fields.isEmpty { section("Request") { fieldsCard(fields) } }
            section("Output") { codeOrNothing(output, empty: "No output") }
        case .environment(_, let fields):
            if !fields.isEmpty { section("Request") { fieldsCard(fields) } }
        case .other(let arguments, let output):
            section("Arguments") { codeOrNothing(arguments, empty: "None") }
            section("Output") { codeOrNothing(output, empty: "No output") }
        }
    }

    // MARK: Building blocks

    private func section(_ label: String, @ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(label)
                .dsSectionHeaderStyle()
                .padding(.horizontal, DSSpacing.xxs)
            content()
        }
    }

    @ViewBuilder private func codeOrNothing(_ text: String?, empty: String) -> some View {
        if let text, !text.isBlank {
            DSCodeBlock(ToolDetail.textPresentation(text))
        } else {
            nothing(empty)
        }
    }

    private func nothing(_ text: String) -> some View {
        Text(text)
            .font(DSType.footnote)
            .foregroundStyle(DSColor.textSecondary)
            .padding(.horizontal, DSSpacing.xxs)
    }

    private func prose(_ text: String) -> some View {
        Text(text)
            .font(DSType.subheadline)
            .foregroundStyle(DSColor.textPrimary)
            .lineSpacing(3)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(DSSpacing.lg)
            .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
    }

    private func card(@ViewBuilder content: () -> some View) -> some View {
        VStack(alignment: .leading, spacing: 0) { content() }
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.xl, style: .continuous))
    }

    private func divider(after index: Int, of count: Int) -> some View {
        Rectangle()
            .fill(index < count - 1 ? DSColor.separatorSubtle : .clear)
            .frame(height: DSSize.hairline)
            .padding(.leading, DSSpacing.lg)
    }

    // MARK: Search results

    private func searchResults(_ results: [ToolDetailContent.SearchResult]) -> some View {
        card {
            ForEach(results) { result in
                let row = HStack(spacing: DSSpacing.sm) {
                    Text(result.text)
                        .font(DSType.monoCode)
                        .foregroundStyle(DSColor.textPrimary)
                        .lineLimit(3)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    if result.path != nil {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(DSColor.chevron)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.horizontal, DSSpacing.lg)
                .padding(.vertical, DSSpacing.ms)
                .frame(minHeight: DSSize.minTapTarget)
                .contentShape(Rectangle())
                if let path = result.path {
                    Button { actions.openFile(path, result.line) } label: { row }
                        .buttonStyle(.plain)
                        .accessibilityHint("Opens the file")
                } else {
                    row
                }
                divider(after: result.id, of: results.count)
            }
        }
    }

    // MARK: Web

    private func webResults(_ results: [ToolDetailContent.WebResult]) -> some View {
        card {
            ForEach(Array(results.enumerated()), id: \.element.id) { index, result in
                Button { actions.openLink(result.url) } label: {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(result.title)
                            .font(DSType.subheadlineMedium)
                            .foregroundStyle(DSColor.textPrimary)
                            .lineLimit(2)
                        Text(Self.display(result.url))
                            .font(DSType.monoSmall)
                            .foregroundStyle(DSColor.accentText)
                            .lineLimit(1)
                            .truncationMode(.middle)
                        if let snippet = result.snippet {
                            Text(snippet)
                                .font(DSType.footnote)
                                .foregroundStyle(DSColor.textSecondary)
                                .lineLimit(3)
                                .padding(.top, 2)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, DSSpacing.lg)
                    .padding(.vertical, DSSpacing.md)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityElement(children: .combine)
                .accessibilityHint("Opens in the browser")
                divider(after: index, of: results.count)
            }
        }
    }

    private func links(_ urls: [URL]) -> some View {
        card {
            ForEach(Array(urls.enumerated()), id: \.offset) { index, url in
                Button { actions.openLink(url) } label: {
                    Text(Self.display(url))
                        .font(DSType.monoCode)
                        .foregroundStyle(DSColor.accentText)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .frame(maxWidth: .infinity, minHeight: DSSize.minTapTarget, alignment: .leading)
                        .padding(.horizontal, DSSpacing.lg)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityHint("Opens in the browser")
                divider(after: index, of: urls.count)
            }
        }
    }

    /// An address without its scheme: `github.com/sudoanmol/bubbles`.
    private static func display(_ url: URL) -> String {
        let text = url.absoluteString
        for scheme in ["https://", "http://"] where text.hasPrefix(scheme) {
            return String(text.dropFirst(scheme.count))
        }
        return text
    }

    // MARK: Fields

    private func fieldsCard(_ fields: [ToolDetailContent.Field]) -> some View {
        card {
            ForEach(Array(fields.enumerated()), id: \.offset) { index, field in
                HStack(alignment: .firstTextBaseline, spacing: DSSpacing.md) {
                    Text(field.label)
                        .font(DSType.subheadline)
                        .foregroundStyle(DSColor.textSecondary)
                    Spacer(minLength: DSSpacing.sm)
                    Text(field.value)
                        .font(DSType.monoCode)
                        .foregroundStyle(DSColor.textPrimary)
                        .multilineTextAlignment(.trailing)
                        .textSelection(.enabled)
                }
                .padding(.horizontal, DSSpacing.lg)
                .padding(.vertical, DSSpacing.ms)
                .frame(minHeight: DSSize.minTapTarget)
                .accessibilityElement(children: .combine)
                divider(after: index, of: fields.count)
            }
        }
    }
}
