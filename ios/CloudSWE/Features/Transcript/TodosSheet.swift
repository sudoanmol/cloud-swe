import SwiftUI

/// The agent's to-do list, opened from the strip above the composer. It follows the live session, so it changes
/// while it is open.
struct TodosSheet: View {
    @Environment(Navigator.self) private var navigator
    let store: ConversationStore
    /// The sheet opens as tall as its list and drags up to full height.
    @State private var headerHeight: CGFloat = 44
    @State private var listHeight: CGFloat = 240

    private var todos: [Todo] { store.session?.todos ?? [] }

    var body: some View {
        VStack(spacing: DSSpacing.lg) {
            header
                .onGeometryChange(for: CGFloat.self, of: \.size.height) { headerHeight = $0 }
            if todos.isEmpty {
                Text("No to-dos yet.")
                    .font(DSType.detail)
                    .foregroundStyle(DSColor.textSecondary)
                    .frame(maxWidth: .infinity, minHeight: 80)
            } else {
                ScrollView {
                    list
                        .padding(.horizontal, DSSpacing.screenMargin)
                        .padding(.bottom, DSSpacing.xl)
                        .onGeometryChange(for: CGFloat.self, of: \.size.height) { listHeight = $0 }
                }
                .scrollBounceBehavior(.basedOnSize)
            }
        }
        .padding(.top, DSSpacing.xl)
        .frame(maxHeight: .infinity, alignment: .top)
        .background(DSColor.background)
        .presentationDetents([.height(fittedHeight), .large])
        .presentationDragIndicator(.visible)
    }

    private var fittedHeight: CGFloat {
        DSSpacing.xl + headerHeight + DSSpacing.lg + (todos.isEmpty ? 80 : listHeight)
    }

    private var header: some View {
        ZStack {
            VStack(spacing: DSSpacing.lineGap) {
                Text("To-dos")
                    .font(DSType.bodyStrong)
                    .foregroundStyle(DSColor.textPrimary)
                    .accessibilityAddTraits(.isHeader)
                Text("\(todos.count { $0.status.known == .completed }) of \(todos.count) done")
                    .font(DSType.footnote)
                    .foregroundStyle(DSColor.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.horizontal, DSSize.circleButton + DSSpacing.md)

            DSGlassCircleButton(.close, appearance: .muted) { navigator.dismissSheet() }
                .frame(maxWidth: .infinity, alignment: .trailing)
        }
        .padding(.horizontal, DSSpacing.screenMargin)
    }

    private var list: some View {
        VStack(spacing: 0) {
            ForEach(Array(todos.enumerated()), id: \.element.id) { index, todo in
                if index > 0 {
                    Rectangle()
                        .fill(DSColor.separator)
                        .frame(height: DSSize.hairline)
                        .padding(.horizontal, DSSpacing.lg)
                }
                TodoRow(todo: todo)
            }
        }
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.card, style: .continuous))
    }
}

private struct TodoRow: View {
    let todo: Todo

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: DSSpacing.md) {
            icon
                .frame(width: 20, height: 20)
                .alignmentGuide(.firstTextBaseline) { $0[VerticalAlignment.center] + 6 }
            VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                Text(todo.subject)
                    .font(status == .inProgress ? DSType.bodyStrong : DSType.body)
                    .strikethrough(status == .completed)
                    .foregroundStyle(status == .completed ? DSColor.textSecondary : DSColor.textPrimary)
                if status == .inProgress {
                    Text("Working on this now")
                        .font(DSType.detail)
                        .foregroundStyle(DSColor.accentText)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(.horizontal, DSSpacing.lg)
        .padding(.vertical, DSSpacing.md)
        .accessibilityElement(children: .combine)
        .accessibilityValue(statusName)
    }

    private var status: Todo.Status? { todo.status.known }

    @ViewBuilder private var icon: some View {
        switch status {
        case .completed:
            Image(systemName: "checkmark.circle.fill")
                .font(.system(size: 19))
                .foregroundStyle(DSColor.textTertiary)
        case .inProgress:
            ArcSpinner(size: 18)
        case .pending, nil:
            Circle()
                .stroke(DSColor.textTertiary, style: StrokeStyle(lineWidth: 1.6, dash: [2.6, 2.6]))
                .frame(width: 18, height: 18)
        }
    }

    private var statusName: String {
        switch status {
        case .completed: "Done"
        case .inProgress: "In progress"
        case .pending, nil: "Not started"
        }
    }
}

/// The to-do strip's words: the task in progress (or next), its place in the list, and how much is done.
nonisolated struct TodoProgress: Hashable, Sendable {
    let title: String
    let text: String
    let fraction: Double

    /// Nil when there is nothing left to do.
    init?(_ todos: [Todo]) {
        let current = todos.firstIndex { $0.status.known == .inProgress }
            ?? todos.firstIndex { $0.status.known != .completed }
        guard let current else { return nil }
        title = todos[current].subject
        text = "\(current + 1) of \(todos.count)"
        fraction = Double(todos.count { $0.status.known == .completed }) / Double(todos.count)
    }
}
