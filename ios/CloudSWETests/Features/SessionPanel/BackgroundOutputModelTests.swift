import Foundation
import Testing

@testable import CloudSWE

@Suite(.timeLimit(.minutes(1)))
struct BackgroundOutputModelTests {
    @Test func theFirstReadReplacesAndAPullAppendsFromTheLastByte() async throws {
        let (state, session, command) = running()
        let service = SampleService(state)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)

        await model.load()
        #expect(model.text == "abc")
        #expect(model.command?.id == command.id)
        #expect(model.isLive)
        #expect(!model.hasSkippedOutput)

        var next = state
        next.outputs[command.id] = Sample.backgroundOutput("abcdef", command: command)
        service.update { $0 = next }
        await model.refresh()

        #expect(model.text == "abcdef")
        let calls = service.calls(to: .backgroundOutput)
        #expect(calls.count == 2)
        guard case .backgroundOutput(_, _, let query) = try #require(calls.last) else {
            Issue.record("Expected an output call")
            return
        }
        #expect(query.offset == 3)
    }

    @Test func aCutShortAnswerSaysSo() async {
        let (state, session, command) = running()
        var cut = state
        cut.outputs[command.id] = BackgroundOutput(
            command: command, live: true, offset: 5, outputBytes: 11, skippedBytes: 5, text: "def")
        let model = BackgroundOutputModel(
            session: session.id, commandID: command.id, service: SampleService(cut))

        await model.load()
        #expect(model.text == "def")
        #expect(model.hasSkippedOutput)
    }

    @Test func anEndedCommandIsNotLive() async {
        let (state, session, command) = ended()
        let model = BackgroundOutputModel(
            session: session.id, commandID: command.id, service: SampleService(state))

        await model.load()
        #expect(!model.isLive)
        #expect(model.text == "abc")
    }

    @Test func aFailedFirstReadCanBeTriedAgain() async {
        let (state, session, command) = running()
        let service = SampleService(state)
        service.onNext(.backgroundOutput, .fail(.refusal(.backgroundCommandNotFound)))
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)

        await model.load()
        #expect(model.failure?.code == .backgroundCommandNotFound)
        #expect(model.text.isEmpty)

        service.restore(.backgroundOutput)
        await model.retry()
        #expect(model.failure == nil)
        #expect(model.text == "abc")
    }

    @Test func aFailedRefreshKeepsTheOutputItHas() async {
        let (state, session, command) = running()
        let service = SampleService(state)
        let model = BackgroundOutputModel(session: session.id, commandID: command.id, service: service)
        await model.load()

        service.onNext(.backgroundOutput, .fail(.noAnswer))
        await model.refresh()
        #expect(model.text == "abc")
        #expect(model.failure == .noAnswer)
    }

    private func running() -> (SampleState, Session, BackgroundCommand) {
        let command = Sample.backgroundCommand(
            "pnpm dev", state: .running(stopping: false), startedAt: Sample.ago(minutes: 12))
        let session = Sample.session(
            title: "Retry Git proxy pushes on 429", workspace: .running, backgroundCommands: [command])
        var state = SampleState()
        state.add(session)
        state.outputs[command.id] = Sample.backgroundOutput("abc", command: command)
        return (state, session, command)
    }

    private func ended() -> (SampleState, Session, BackgroundCommand) {
        let command = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        let session = Sample.session(
            title: "Retry Git proxy pushes on 429", workspace: .running, backgroundCommands: [command])
        var state = SampleState()
        state.add(session)
        state.outputs[command.id] = Sample.backgroundOutput("abc", command: command)
        return (state, session, command)
    }
}
