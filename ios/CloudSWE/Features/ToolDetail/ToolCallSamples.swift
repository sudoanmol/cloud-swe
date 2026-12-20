#if DEBUG
import Foundation
import SwiftUI
import UIKit

/// The tool calls the tool detail sheet draws in the gallery and its tests: commands, their times and output.
nonisolated enum ToolCallSamples {
    static let cloudSweRepo = Sample.repo(url: "https://github.com/sudoanmol/cloud-swe")

    // MARK: Command output

    enum CommandKind {
        case standard, failed, running, images, imageRead
    }

    struct CommandSample {
        let session: Session
        let entries: [Entry]
        let entry: EntryID
        var attachments: [(ImageRef, Data)] = []
        var live: LiveState = .idle

        var snapshot: Snapshot { ToolCallSamples.snapshot(session, entries, live: live) }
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
        case .imageRead:
            // What the server sends for a read of an image: the image, and empty text.
            let shot = ImageRef(attachmentId: AttachmentID(Sample.uuid(302)), mediaType: Open(.png))
            let arguments: [String: JSONValue] = ["path": .string("/tmp/scoreboard.png")]
            return CommandSample(
                session: session,
                entries: [
                    calls(call, at: now.addingTimeInterval(-2.4), [(ToolCallID("toolu_cmd"), "read", arguments)]),
                    tool(id, at: now, "read", arguments, outcome: .succeeded(output: ""), images: [shot]),
                ], entry: id, attachments: [(shot, screenshot(.light) ?? Data())])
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

    static func exitCode(_ code: Int) -> JSONValue {
        .object(["exitCode": .number(Double(code))])
    }

    /// A small scoreboard screenshot for the images state, drawn with the design system's colours.
    @MainActor static func screenshot(_ scheme: ColorScheme) -> Data? {
        let view = VStack(alignment: .leading, spacing: DSSpacing.xl) {
            HStack {
                Text("Scoreboard")
                    .font(DSType.title)
                Spacer()
                Text("Tonight")
                    .font(DSType.footnote)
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
                .font(DSType.detail)
                .foregroundStyle(DSColor.textSecondary)
            Text(score)
                .font(DSType.screenTitle)
                .foregroundStyle(DSColor.textPrimary)
        }
        .padding(DSSpacing.lg)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DSColor.surface, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
    }
}

#endif
