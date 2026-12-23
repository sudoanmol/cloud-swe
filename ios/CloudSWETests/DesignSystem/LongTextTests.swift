import SwiftUI
import Testing

@testable import CloudSWE

struct LongTextTests {
    private func height(_ view: some View, _ size: DynamicTypeSize) -> CGFloat {
        UIHostingController(rootView: view.environment(\.dynamicTypeSize, size))
            .sizeThatFits(in: CGSize(width: 340, height: CGFloat.greatestFiniteMagnitude)).height
    }

    private func words(_ count: Int) -> String { Array(repeating: "retry", count: count).joined(separator: " ") }

    @Test func aThoughtIsCutAtThreeLinesOnlyBelowTheAccessibilitySizes() {
        func rows(_ text: String) -> [AnyView] {
            let group = TranscriptRow.ToolGroup(
                summary: "Read 1 file", count: 1, activity: "Thinking", thought: text, failed: false, isExpanded: false)
            return [true, false].map { isLive in
                AnyView(ThoughtRow(thought: .init(text: text + ".\n\nMore.", isLive: isLive), toggle: {}))
            } + [AnyView(ToolGroupRow(group: group, toggle: {}))]
        }
        for (short, long) in zip(rows(words(30)), rows(words(60))) {
            #expect(height(short, .large) == height(long, .large))
            #expect(height(short, .accessibility1) < height(long, .accessibility1))
        }
    }

    @Test func aFilesNameTakesThreeLinesAtTheAccessibilitySizes() {
        func row(_ name: String) -> FileRow {
            FileRow(entry: FileEntry(name: name, path: name, kind: Open(.file), size: 1), action: {})
        }
        #expect(height(row("a.ts"), .large) == height(row(words(30)), .large))
        #expect(height(row("a.ts"), .accessibility1) * 2 < height(row(words(30)), .accessibility1))
        #expect(height(row(words(30)), .accessibility1) == height(row(words(60)), .accessibility1))
    }

    @Test func aLongOutputLaysOutOnlyTheRowsOnScreen() async throws {
        let output = (1...2_000).map { "line \($0)" }.joined(separator: "\n")
        let screen = OnScreen(ScrollView { DSCodeBlock(output) })
        try await screen.find("line 1")
        #expect(screen.labels.count < 200)
        screen.scrollToEnd()
        try await screen.find("line 2000")
        #expect(screen.labels.count < 200)
    }
}
