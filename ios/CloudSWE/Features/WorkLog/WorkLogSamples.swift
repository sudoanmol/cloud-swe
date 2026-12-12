#if DEBUG
import Foundation
import SwiftUI
import UIKit

/// The content the work log and the command output sheet draw: the same steps, commands, times and output.
nonisolated enum WorkLogSamples {
    /// 9:39:40, six minutes and twelve seconds before the sample clock.
    static let start = Sample.ago(minutes: 6.2)

    static let bubblesRepo = Sample.repo(url: "https://github.com/sudoanmol/bubbles")
    static let cloudSweRepo = Sample.repo(url: "https://github.com/sudoanmol/cloud-swe")

    // MARK: Work log

    static var boardSession: Session {
        Sample.session(
            id: "dark-mode", title: "Dark mode for the scoreboard", workspace: .stopped, run: .completed("run-dark"),
            repos: [bubblesRepo], updatedAt: start.addingTimeInterval(372))
    }

    static var boardSnapshot: Snapshot { snapshot(boardSession, boardEntries) }

    /// 14 steps in 7 groups over 6m 12s: a thought, 3 reads, 3 commands, 4 edits, a failed typecheck, a passing test
    /// and the pull request it opened.
    static var boardEntries: [Entry] {
        let at = { (seconds: Double) in start.addingTimeInterval(seconds) }
        return [
            Sample.user(
                "Add a dark mode to the scoreboard that follows the system setting, with a manual override.", id: "1",
                at: at(0)),
            Sample.assistant(
                nil,
                reasoning:
                    "Theme should follow the system setting first, then a manual override. Let me read the scoreboard "
                    + "and its styles before I change anything.",
                id: "2", at: at(4)),

            calls(
                "3", at: at(8),
                [
                    (ToolCallID("toolu_4"), "read", ["path": .string("Scoreboard.tsx")]),
                    (ToolCallID("toolu_5"), "read", ["path": .string("styles.css")]),
                    (ToolCallID("toolu_6"), "read", ["path": .string("package.json")]),
                ]),
            tool(
                "4", at: at(10), "read", ["path": .string("Scoreboard.tsx")], outcome: .succeeded(output: nil)),
            tool("5", at: at(10.5), "read", ["path": .string("styles.css")], outcome: .succeeded(output: nil)),
            tool("6", at: at(11), "read", ["path": .string("package.json")], outcome: .succeeded(output: nil)),

            calls(
                "7", at: at(20),
                [
                    (ToolCallID("toolu_8"), "bash", ["command": .string("rg \"color:\"")]),
                    (ToolCallID("toolu_9"), "bash", ["command": .string("pnpm ls")]),
                    (ToolCallID("toolu_10"), "bash", ["command": .string("git status")]),
                ]),
            tool("8", at: at(21), "bash", ["command": .string("rg \"color:\"")], outcome: .succeeded(output: "")),
            tool("9", at: at(22), "bash", ["command": .string("pnpm ls")], outcome: .succeeded(output: "")),
            tool("10", at: at(23), "bash", ["command": .string("git status")], outcome: .succeeded(output: "")),

            calls(
                "11", at: at(338),
                [
                    (ToolCallID("toolu_12"), "edit", ["path": .string("Scoreboard.tsx")]),
                    (ToolCallID("toolu_13"), "edit", ["path": .string("styles.css")]),
                    (ToolCallID("toolu_14"), "edit", ["path": .string("settings.tsx")]),
                    (ToolCallID("toolu_15"), "edit", ["path": .string("theme.test.ts")]),
                ]),
            edit("12", at: at(340), "Scoreboard.tsx", added: 212, removed: 19),
            edit("13", at: at(341), "styles.css", added: 120, removed: 8),
            edit("14", at: at(342), "settings.tsx", added: 60, removed: 6),
            edit("15", at: at(343), "theme.test.ts", added: 20, removed: 4),

            calls(
                "16", at: at(353),
                [(ToolCallID("toolu_17"), "bash", ["command": .string("pnpm typecheck")])]),
            tool(
                "17", at: at(355), "bash", ["command": .string("pnpm typecheck")],
                outcome: .failed(.init(message: "Command exited with code 2", output: typecheckOutput)),
                structuredOutput: exitCode(2)),

            calls("18", at: at(356), [(ToolCallID("toolu_19"), "bash", ["command": .string("pnpm test")])]),
            tool(
                "19", at: at(368), "bash", ["command": .string("pnpm test")],
                outcome: .succeeded(output: Sample.testOutput), structuredOutput: exitCode(0)),

            calls(
                "20", at: at(370),
                [(ToolCallID("toolu_21"), "bash", ["command": .string("gh pr create --base main")])]),
            tool(
                "21", at: at(372), "bash", ["command": .string("gh pr create --base main")],
                outcome: .succeeded(output: "https://github.com/sudoanmol/bubbles/pull/8\n"),
                structuredOutput: exitCode(0)),
        ]
    }

    // MARK: Work log, running

    static var runningSession: Session {
        Sample.session(
            id: "retry-proxy", title: "Retry Git proxy pushes on 429", run: .running("run-retry"),
            repos: [cloudSweRepo], todos: Sample.todos, updatedAt: Sample.now)
    }

    static var runningSnapshot: Snapshot {
        snapshot(runningSession, TranscriptSamples.retryEntries(last: .succeeded(output: "")))
    }

    static var runningLive: LiveState {
        Sample.live(
            tools: [
                Sample.toolActivity(
                    arguments: ["command": .string("pnpm --filter server test proxy --watch")],
                    outcome: .running(output: "> server@0.0.0 test\n> node --test test/proxy.test.ts\n"),
                    callID: ToolCallID("toolu_live")),
                Sample.toolActivity(
                    "codemode", arguments: [:], outcome: .running(output: nil), callID: ToolCallID("toolu_script"),
                    nestedCalls: [
                        .init(
                            localId: 1, name: "read", argumentsPreview: "\"src/git/proxy.ts\"",
                            status: Open(.succeeded), durationMs: 42, error: nil),
                        .init(
                            localId: 2, name: "bash", argumentsPreview: "\"pnpm test proxy\"",
                            status: Open(.running), durationMs: nil, error: nil),
                    ]),
            ])
    }

    static let runningStarts: [ToolCallID: Date] = [
        ToolCallID("toolu_live"): Sample.now.addingTimeInterval(-12),
        ToolCallID("toolu_script"): Sample.now.addingTimeInterval(-3),
    ]

    static var runningSnapshotWithLive: Snapshot {
        let base = runningSnapshot
        return Snapshot(
            conversationId: base.conversationId, session: base.session, history: base.history, live: runningLive)
    }

    // MARK: Command output

    enum CommandKind {
        case standard, failed, running, images
    }

    struct CommandSample {
        let session: Session
        let entries: [Entry]
        let entry: EntryID
        var attachments: [(ImageRef, Data)] = []
        var live: LiveState = .idle

        var snapshot: Snapshot { WorkLogSamples.snapshot(session, entries, live: live) }
    }

    static var commandSession: Session {
        Sample.session(
            id: "retry-proxy", title: "Retry Git proxy pushes on 429", workspace: .stopped,
            run: .completed("run-retry"), repos: [cloudSweRepo], updatedAt: Sample.now)
    }

    static let typecheckOutput = """
        > bubbles@0.0.0 typecheck
        > tsc --noEmit

        src/scoreboard.tsx(44,7): error TS2304: Cannot find name 'theme'.
        """

    static let runOutput = """
        > bubbles@0.0.0 dev
        > vite

          VITE v8.0.0  ready in 412 ms

          ➜  Local:   http://localhost:5173/
          ➜  press h + enter to show help
        """

    @MainActor static func command(_ kind: CommandKind) -> CommandSample {
        let now = Sample.now
        let id = EntryID("cmd")
        let call = EntryID("call")
        let session = commandSession
        switch kind {
        case .standard:
            return CommandSample(
                session: session,
                entries: [
                    calls(
                        call, at: now.addingTimeInterval(-14.2),
                        [(ToolCallID("toolu_cmd"), "bash", ["command": .string("pnpm --filter server test proxy")])]),
                    tool(
                        id, at: now, "bash", ["command": .string("pnpm --filter server test proxy")],
                        outcome: .succeeded(output: Sample.testOutput), structuredOutput: exitCode(0)),
                ], entry: id)
        case .failed:
            return CommandSample(
                session: session,
                entries: [
                    calls(
                        call, at: now.addingTimeInterval(-1.6),
                        [(ToolCallID("toolu_cmd"), "bash", ["command": .string("pnpm typecheck")])]),
                    tool(
                        id, at: now, "bash", ["command": .string("pnpm typecheck")],
                        outcome: .failed(.init(message: "Command exited with code 2", output: typecheckOutput)),
                        structuredOutput: exitCode(2)),
                ], entry: id)
        case .running:
            return CommandSample(
                session: session,
                entries: [
                    calls(
                        call, at: now.addingTimeInterval(-8),
                        [(ToolCallID("toolu_cmd"), "bash", ["command": .string("pnpm dev")])]),
                    tool(
                        id, at: now, "bash", ["command": .string("pnpm dev")],
                        outcome: .running(output: runOutput), structuredOutput: exitCode(0)),
                ], entry: id)
        case .images:
            let latte = ImageRef(attachmentId: AttachmentID(Sample.uuid(300)), mediaType: Open(.png))
            let mocha = ImageRef(attachmentId: AttachmentID(Sample.uuid(301)), mediaType: Open(.png))
            let data = [
                (latte, screenshot(.light) ?? Data()),
                (mocha, screenshot(.dark) ?? Data()),
            ]
            return CommandSample(
                session: session,
                entries: [
                    calls(
                        call, at: now.addingTimeInterval(-3.5),
                        [(ToolCallID("toolu_cmd"), "bash", ["command": .string("node scripts/shots.mjs")])]),
                    tool(
                        id, at: now, "bash", ["command": .string("node scripts/shots.mjs")],
                        outcome: .succeeded(output: "Wrote scoreboard-latte.png and scoreboard-mocha.png."),
                        structuredOutput: exitCode(0), images: [latte, mocha]),
                ], entry: id, attachments: data)
        }
    }

    // MARK: Builders

    static func snapshot(_ session: Session, _ entries: [Entry], live: LiveState = .idle) -> Snapshot {
        Snapshot(
            conversationId: session.activeConversationId, session: session,
            history: HistoryResponse(entries: entries, nextCursor: nil), live: live)
    }

    static func calls(
        _ id: EntryID, at date: Date, _ calls: [(ToolCallID, String, [String: JSONValue])]
    ) -> Entry {
        Sample.assistant(
            nil,
            calls: calls.map { ContentBlock.ToolCall(toolCallId: $0.0, name: $0.1, arguments: $0.2) },
            id: id, at: date)
    }

    static func tool(
        _ id: EntryID, at date: Date, _ name: String = "bash", _ arguments: [String: JSONValue],
        outcome: ToolOutcome, structuredOutput: JSONValue? = nil, details: JSONValue? = nil,
        nested: [NestedCallSummary] = [], images: [ImageRef] = []
    ) -> Entry {
        Entry(
            id: id, createdAt: date,
            body: .tool(
                ToolActivity(
                    toolCallId: ToolCallID("toolu_\(id.rawValue)"), parentToolCallId: nil, taskId: nil,
                    name: name, arguments: arguments, outcome: outcome, structuredOutput: structuredOutput,
                    details: details, nestedCalls: nested, images: images)))
    }

    static func edit(_ id: EntryID, at date: Date, _ path: String, added: Int, removed: Int) -> Entry {
        tool(
            id, at: date, "edit", ["path": .string(path)], outcome: .succeeded(output: nil),
            details: .object(["patch": .string(TranscriptSamples.patch(added: added, removed: removed))]))
    }

    static func exitCode(_ code: Int) -> JSONValue {
        .object(["exitCode": .number(Double(code))])
    }

    /// A small scoreboard screenshot for the images state, drawn with the design system's colours.
    @MainActor static func screenshot(_ scheme: ColorScheme) -> Data? {
        let view = VStack(alignment: .leading, spacing: DSSpacing.xl) {
            HStack {
                Text("Scoreboard")
                    .font(DSType.cardTitle)
                Spacer()
                Text("Tonight")
                    .font(DSType.microRegular)
            }
            .foregroundStyle(DSColor.textPrimary)

            HStack(spacing: DSSpacing.lg) {
                column("Team Ada", "84")
                column("Team Grace", "76")
            }
        }
        .padding(DSSpacing.xxl)
        .frame(width: 640, height: 360, alignment: .topLeading)
        .background(DSColor.background)
        .environment(\.colorScheme, scheme)

        let renderer = ImageRenderer(content: view)
        renderer.scale = 2
        return renderer.uiImage?.pngData()
    }

    @MainActor private static func column(_ name: String, _ score: String) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            Text(name)
                .font(DSType.subheadline)
                .foregroundStyle(DSColor.textSecondary)
            Text(score)
                .font(DSType.screenTitle)
                .foregroundStyle(DSColor.textPrimary)
        }
        .padding(DSSpacing.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.lg, style: .continuous))
    }
}

#endif
