import SwiftUI

/// What a work-log row can ask the screen to do.
struct WorkLogActions {
    var openCommand: (EntryID) -> Void
    var openFile: (String) -> Void
    var openLink: (URL) -> Void
}

/// One step of 17's work log: a circle icon, what happened, and either a disclosure for its calls or the place it
/// opens. A row is one button; its grouped calls and a script's nested calls open below it.
struct WorkLogRowView: View {
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    let step: WorkLogLayout.Step
    let entries: [EntryID: Entry]
    let actions: WorkLogActions

    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if canAct {
                Button(action: perform) { row }
                    .buttonStyle(.plain)
                    .accessibilityHint(hint)
            } else {
                row
            }
            if isExpanded { expanded }
        }
        .overlay(alignment: .bottom) {
            Rectangle()
                .fill(DSColor.separatorSubtle)
                .frame(height: DSSize.hairline)
        }
    }

    // MARK: Row

    private var row: some View {
        HStack(alignment: .center, spacing: DSSpacing.md) {
            iconCircle

            VStack(alignment: .leading, spacing: 2) {
                Text(step.title)
                    .font(step.isCodeTitle ? DSType.monoBodyMedium : DSType.subheadlineMedium)
                    .foregroundStyle(DSColor.textPrimary)
                    .lineLimit(typeSize.isAccessibilitySize ? nil : 1)
                    .truncationMode(.middle)
                if let outcome = step.outcome { outcomeLine(outcome) }
                if let detail = step.detail { detailLine(detail) }
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            trailing
        }
        .padding(.vertical, DSSpacing.ms)
        .padding(.horizontal, DSSpacing.xxs)
        .frame(minHeight: 60, alignment: .leading)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }

    private var iconCircle: some View {
        ZStack {
            Circle().fill(iconBackground)
            if step.isWorking {
                ArcSpinner(size: 14)
            } else {
                Image(systemName: symbol)
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(iconColour)
            }
        }
        .frame(width: DSSize.rowIconCircle, height: DSSize.rowIconCircle)
        .accessibilityHidden(true)
    }

    @ViewBuilder private var trailing: some View {
        if canExpand {
            Image(systemName: "chevron.right")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(DSColor.chevron)
                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                .animation(reduceMotion ? nil : DSMotion.snappy, value: isExpanded)
                .frame(width: 16)
                .accessibilityHidden(true)
        } else if step.link != nil {
            Image(systemName: "arrow.up.right")
                .font(.system(size: 13, weight: .semibold))
                .foregroundStyle(DSColor.chevron)
                .frame(width: 16)
                .accessibilityHidden(true)
        } else if directAction != nil {
            Image(systemName: "chevron.right")
                .font(.system(size: 14, weight: .semibold))
                .foregroundStyle(DSColor.chevron)
                .frame(width: 16)
                .accessibilityHidden(true)
        }
    }

    // MARK: Detail

    private func outcomeLine(_ outcome: WorkLogLayout.Step.Outcome) -> some View {
        HStack(alignment: .firstTextBaseline, spacing: 0) {
            Text(outcome.word)
                .font(DSType.footnoteSemibold)
                .foregroundStyle(outcomeColour(outcome.tone))
            if let rest = outcome.rest, !rest.isEmpty {
                Text(" · \(rest)")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
            }
        }
        .lineLimit(1)
    }

    @ViewBuilder private func detailLine(_ detail: WorkLogLayout.Step.Detail) -> some View {
        switch detail {
        case .code(let text):
            Text(text)
                .font(DSType.monoSmall)
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
                .truncationMode(.middle)
        case .prose(let text):
            Text(text)
                .font(DSType.footnote)
                .foregroundStyle(DSColor.textSecondary)
                .lineLimit(typeSize.isAccessibilitySize ? 2 : 1)
        case .diff(let prefix, let added, let removed):
            HStack(spacing: DSSpacing.xxs) {
                Text("\(prefix) ·")
                    .font(DSType.monoSmall)
                    .foregroundStyle(DSColor.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                DSDiffCountLabel(additions: added, deletions: removed)
                    .layoutPriority(1)
            }
        }
    }

    // MARK: Expanded

    @ViewBuilder private var expanded: some View {
        if let reasoning = fullReasoning {
            Text(reasoning)
                .font(DSType.subheadline)
                .foregroundStyle(DSColor.textSecondary)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.leading, DSSize.rowIconCircle + DSSpacing.md)
                .padding(.trailing, DSSpacing.xxs)
                .padding(.bottom, DSSpacing.md)
        } else if !step.nested.isEmpty {
            VStack(alignment: .leading, spacing: DSSpacing.sm) {
                ForEach(step.nested) { call in NestedCallRow(call: call) }
            }
            .padding(.leading, DSSize.rowIconCircle + DSSpacing.md)
            .padding(.trailing, DSSpacing.xxs)
            .padding(.bottom, DSSpacing.md)
        } else {
            VStack(alignment: .leading, spacing: 0) {
                ForEach(step.entries, id: \.self) { id in
                    if let entry = entries[id], case .tool(let tool) = entry.body {
                        WorkLogCallRow(tool: tool, entry: id, actions: actions)
                    }
                }
            }
            .padding(.leading, DSSize.rowIconCircle + DSSpacing.md)
            .padding(.trailing, DSSpacing.xxs)
            .padding(.bottom, DSSpacing.sm)
        }
    }

    private var fullReasoning: String? {
        guard step.icon == .thought, let id = step.entries.first,
            let entry = entries[id], case .message(let message) = entry.body
        else { return nil }
        let parts = message.content.compactMap { block -> String? in
            if case .reasoning(let text) = block, !text.isEmpty { text } else { nil }
        }
        return parts.isEmpty ? nil : parts.joined(separator: "\n\n")
    }

    // MARK: Actions

    private var canExpand: Bool {
        if !step.nested.isEmpty { return true }
        if step.entries.count > 1 { return true }
        if let reasoning = fullReasoning { return reasoning.count > 90 || reasoning.contains("\n") }
        return false
    }

    private var directAction: (() -> Void)? {
        if let output = step.output { return { actions.openCommand(output) } }
        if let link = step.link { return { actions.openLink(link) } }
        if let path = filePath { return { actions.openFile(path) } }
        return nil
    }

    private var filePath: String? {
        guard step.entries.count == 1, let id = step.entries.first,
            let entry = entries[id], case .tool(let tool) = entry.body
        else { return nil }
        switch step.icon {
        case .file, .edit: return tool.workLogString("path")
        default: return nil
        }
    }

    private var canAct: Bool { canExpand || directAction != nil }

    private func perform() {
        if canExpand {
            withAnimation(reduceMotion ? nil : DSMotion.snappy) { isExpanded.toggle() }
        } else {
            directAction?()
        }
    }

    private var hint: String {
        if canExpand {
            if step.icon == .thought { return "Shows the whole thought" }
            if !step.nested.isEmpty { return "Shows the calls this script made" }
            return "Shows the calls this step made"
        }
        if step.link != nil { return "Opens in the browser" }
        if step.output != nil { return "Opens the command output" }
        return "Opens the file"
    }

    // MARK: Colours and symbols

    private var iconBackground: Color {
        switch step.tone {
        case .neutral, .working: DSColor.surfaceSubtle
        case .failed: DSColor.statusErrorSoft
        case .attention: DSColor.statusNeedsYouSoft
        case .success: DSColor.statusSuccessSoft
        }
    }

    private var iconColour: Color {
        switch step.tone {
        case .neutral: DSColor.textTertiary
        case .working: DSColor.accent
        case .failed: DSColor.statusError
        case .attention: DSColor.statusNeedsYouText
        case .success: DSColor.statusSuccess
        }
    }

    private var symbol: String {
        switch step.icon {
        case .thought: "sparkle"
        case .file: "doc"
        case .terminal: "apple.terminal"
        case .edit: "pencil"
        case .search: "magnifyingglass"
        case .folder: "folder"
        case .web: "globe"
        case .script: "curlybraces"
        case .git: "arrow.triangle.branch"
        case .environment: "key"
        case .other: "wrench.and.screwdriver"
        }
    }

    private func outcomeColour(_ tone: WorkLogLayout.Step.Tone) -> Color {
        switch tone {
        case .neutral: DSColor.textSecondary
        case .working: DSColor.accentText
        case .failed: DSColor.statusError
        case .attention: DSColor.statusNeedsYouText
        case .success: DSColor.statusSuccessText
        }
    }
}

/// One call inside a grouped step: a command opens its output, a read or edit opens the file.
private struct WorkLogCallRow: View {
    let tool: ToolActivity
    let entry: EntryID
    let actions: WorkLogActions

    var body: some View {
        if let summary = ToolSummary(tool) {
            let isCommand = tool.name == "bash"
            let path = tool.workLogString("path")
            if let action {
                Button(action: action) { label(summary, isCommand: isCommand, path: path) }
                    .buttonStyle(.plain)
                    .accessibilityHint(isCommand ? "Opens the command output" : "Opens the file")
            } else {
                label(summary, isCommand: isCommand, path: path)
            }
        }
    }

    private var action: (() -> Void)? {
        if tool.name == "bash" { return { actions.openCommand(entry) } }
        if let path = tool.workLogString("path"), ["read", "edit", "write"].contains(tool.name) {
            return { actions.openFile(path) }
        }
        return nil
    }

    @ViewBuilder
    private func label(_ summary: ToolSummary, isCommand: Bool, path: String?) -> some View {
        HStack(spacing: DSSpacing.sm) {
            Group {
                if isCommand {
                    Text(summary.target ?? summary.runningText)
                        .font(DSType.monoCode)
                        .foregroundStyle(DSColor.textPrimary)
                } else if let path, summary.icon == .file || summary.icon == .edit {
                    Text("\(summary.verb) \(path)")
                        .font(DSType.monoCode)
                        .foregroundStyle(DSColor.textPrimary)
                } else {
                    Text([summary.verb, summary.target].compactMap(\.self).joined(separator: " "))
                        .foregroundStyle(DSColor.textSecondary)
                }
            }
            .font(DSType.subheadline)
            .lineLimit(1)
            .truncationMode(.middle)

            Spacer(minLength: DSSpacing.xs)

            if let counts = tool.workLogPatchCounts {
                DSDiffCountLabel(additions: counts.added, deletions: counts.removed)
            }
            if case .failed = tool.outcome {
                Text("Failed")
                    .font(DSType.footnoteSemibold)
                    .foregroundStyle(DSColor.statusError)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.vertical, DSSpacing.sm)
        .contentShape(Rectangle())
        .accessibilityElement(children: .combine)
    }
}

/// One call a code-mode script made, with its status and time.
private struct NestedCallRow: View {
    let call: NestedCallSummary

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(spacing: DSSpacing.xs) {
                statusIcon
                    .frame(width: 14)
                Text(call.name)
                    .font(DSType.monoCode)
                    .foregroundStyle(DSColor.textPrimary)
                Text(call.argumentsPreview)
                    .font(DSType.monoSmall)
                    .foregroundStyle(DSColor.textSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: DSSpacing.xs)
                if let milliseconds = call.durationMs {
                    Text(Self.duration(milliseconds))
                        .font(DSType.footnoteMedium)
                        .monospacedDigit()
                        .foregroundStyle(DSColor.textSecondary)
                }
            }
            if let error = call.error, !error.isEmpty {
                Text(error)
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.statusError)
                    .lineLimit(2)
                    .padding(.leading, 14 + DSSpacing.xs)
            }
        }
        .accessibilityElement(children: .combine)
    }

    @ViewBuilder private var statusIcon: some View {
        switch call.status.known {
        case .running:
            ArcSpinner(size: 12)
        case .succeeded:
            Image(systemName: "checkmark.circle")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(DSColor.statusSuccess)
        case .failed:
            Image(systemName: "xmark.circle")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(DSColor.statusError)
        case .interrupted:
            Image(systemName: "minus.circle")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(DSColor.textTertiary)
        case nil:
            Image(systemName: "circle")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(DSColor.textTertiary)
        }
    }

    private static func duration(_ milliseconds: Double) -> String {
        if milliseconds < 1_000 { return "\(Int(milliseconds.rounded()))ms" }
        return String(format: "%.1fs", milliseconds / 1_000)
    }
}
