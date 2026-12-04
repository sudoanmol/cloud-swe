import Foundation
import Testing

@testable import CloudSWE

/// 12's content, read from the same samples the gallery draws.
struct CommandOutputTests {
    private func output(
        _ kind: WorkLogSamples.CommandKind, now: Date = Sample.now
    ) throws -> CommandOutput {
        let sample = WorkLogSamples.command(kind)
        return try #require(
            CommandOutput(entries: sample.entries, id: sample.entry, session: sample.session, now: now))
    }

    @Test func readsTheCommandsFacts() throws {
        let output = try output(.standard)
        #expect(output.command == "pnpm --filter server test proxy")
        #expect(output.cwd == "~/cloud-swe")
        #expect(output.exit == .succeeded(code: 0))
        #expect(output.exitLabel == "Exit 0")
        #expect(output.output == Sample.testOutput)
        #expect(abs((output.seconds ?? 0) - 14.2) < 0.01)
        #expect(!output.isRunning)
        #expect(output.images.isEmpty)
        #expect(output.note == nil)
    }

    @Test func readsAFailedCommand() throws {
        let output = try output(.failed)
        #expect(output.exit == .failed(code: 2, message: "Command exited with code 2"))
        #expect(output.exitLabel == "Exit 2")
        #expect(output.output?.contains("error TS2304") == true)
        #expect(abs((output.seconds ?? 0) - 1.6) < 0.01)
        #expect(!output.isRunning)
    }

    @Test func readsARunningCommand() throws {
        let output = try output(.running)
        #expect(output.exit == .running)
        #expect(output.exitLabel == "Running")
        #expect(output.isRunning)
        #expect(abs((output.seconds ?? 0) - 8) < 0.01)
        #expect(output.output?.contains("VITE") == true)
    }

    @Test func readsTheImagesAToolReturned() throws {
        let output = try output(.images)
        #expect(output.images.count == 2)
        #expect(output.exit == .succeeded(code: 0))
    }

    @Test func saysWhenTheEntryIsGone() {
        let sample = WorkLogSamples.command(.standard)
        #expect(
            CommandOutput(entries: sample.entries, id: "missing", session: sample.session, now: Sample.now) == nil)
    }

    @Test func keepsAReasonOnlyWhenThereIsNoOutput() throws {
        let base = Sample.ago(minutes: 1)
        let entry = WorkLogSamples.tool(
            "1", at: base, "bash", ["command": .string("node seed.mjs")],
            outcome: .uncertain(.init(operationId: "op-1", reason: "The sandbox restarted.", output: nil)))
        let output = try #require(
            CommandOutput(entries: [entry], id: "1", session: nil, now: Sample.now))
        #expect(output.note == "The sandbox restarted.")
        #expect(output.exitLabel == "Outcome unknown")
        #expect(output.cwd == nil)
    }

    @Test func keepsAnImageAfterTheFirstRead() async throws {
        let sample = WorkLogSamples.command(.images)
        let service = SampleService(.chats)
        service.update { state in
            state.sessions[sample.session.id] = sample.session
            for (ref, data) in sample.attachments {
                state.attachments[SampleAttachmentKey(id: ref.attachmentId, original: false)] = AttachmentBytes(
                    data: data, mediaType: ref.mediaType.rawValue)
            }
        }
        let output = try #require(
            CommandOutput(entries: sample.entries, id: sample.entry, session: sample.session, now: Sample.now))
        let ref = try #require(output.images.first)
        let cache = ToolImageCache(service: service, session: sample.session.id)
        let first = try await cache.image(ref)
        let second = try await cache.image(ref)
        #expect(first === second)
        #expect(service.calls(to: .attachment).count == 1)
    }
}
