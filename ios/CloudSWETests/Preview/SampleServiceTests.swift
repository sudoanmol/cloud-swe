import Foundation
import Testing

@testable import CloudSWE

private func ref(_ service: SampleService, _ title: String = "Retry Git proxy pushes on 429") throws -> ConversationRef {
    try service.conversation(title)
}

private func session(of message: StreamMessage?) -> Session? {
    if case .session(let session) = message?.event { session } else { nil }
}

@Suite(.timeLimit(.minutes(1)))
struct SampleServiceRouteTests {
    @Test func everyRouteAnswers() async throws {
        let service = SampleService()
        let running = try ref(service)
        let idle = try ref(service, "Dark mode for the scoreboard")
        let flaky = try service.chat("Fix the flaky keep-alive test")

        let created = try await service.createSession(CreateSessionRequest(operationId: "op-create"))
        #expect(created.session.title == nil)
        #expect(try await service.sessions(ListSessionsQuery()).sessions.count == 7)
        #expect(try await service.searchSessions(SearchSessionsQuery(query: "scoreboard")).results.count == 2)
        #expect(try await service.session(running.session).id == running.session)
        let model = ModelChoice(id: .haiku, effort: .low)
        let updated = try await service.updateSession(running.session, UpdateSessionRequest(model: model))
        #expect(updated.model.id == ModelID.haiku.rawValue)
        #expect(try await service.archiveSession(idle.session).archivedAt == Sample.now)
        #expect(try await service.unarchiveSession(idle.session).archivedAt == nil)

        let send = SubmitMessageRequest(operationId: "op-send", mode: .steer, text: "Cap the wait at 60 seconds.")
        let receipt = try await service.submitMessage(send, to: running)
        #expect(try await service.operation("op-send", in: running.session) == .message(receipt))
        let cancel = CancelRunRequest(operationId: "op-cancel", runId: receipt.runId)
        let cancelled = try await service.cancelRun(cancel, in: running)
        #expect(cancelled.restoredMessages.map(\.text) == ["Cap the wait at 60 seconds."])
        try await service.compact(CompactRequest(), in: running)
        #expect(try await service.session(running.session).compaction != nil)
        let rewound = try await service.rewind(RewindRequest(operationId: "op-rewind", before: "3"), in: idle)
        #expect(rewound.conversationId == "2")
        #expect(try await service.snapshot(of: running).history.entries.count == 4)
        #expect(try await service.history(of: running, PageQuery()).entries.count == 4)
        var events = service.events(of: running, resume: .fresh).makeAsyncIterator()
        #expect(try await events.next() != nil)

        let question = try #require(flaky.questions.last)
        let answered = try await service.answerQuestion(
            question.id, in: flaky.id, .answers([AnswerItem(questionIndex: 0, optionIndexes: [1])], globalNote: " ok "))
        guard case .answered(let answer) = answered.state else {
            Issue.record("Not answered")
            return
        }
        #expect(answer.answers == [ResolvedAnswer(questionIndex: 0, selected: ["Only this test"], text: nil, notes: nil)])
        #expect(answer.globalNote == "ok")
        service.update { state in
            state.add(Sample.session(title: "Secrets", secretRequests: [Sample.secretRequest()]))
        }
        let secrets = try service.chat("Secrets")
        let provided = try await service.answerSecretRequest(
            Sample.secretRequest().id, in: secrets.id, .provide(value: "v", hosts: ["api.stripe.com"]))
        #expect(provided.state == .known(.provided))

        let server = Sample.backgroundCommands[0]
        let output = try await service.backgroundOutput(of: server.id, in: running.session, .init(offset: 5))
        #expect(output.text.hasPrefix("ready in"))
        #expect(output.offset == 5)
        #expect(output.live)
        let stopped = try await service.stopBackgroundCommand(server.id, in: running.session)
        #expect(!stopped.isOpen)

        #expect(try await service.files(in: running.session, FilePathQuery()).entries.map(\.name) == ["cloud-swe"])
        let found = try await service.searchFiles(in: running.session, FileSearchQuery(query: "PROXY"))
        #expect(found.matches.map(\.name) == ["proxy.ts"])
        let path = FilePathQuery(path: "cloud-swe/server/src/git/proxy.ts")
        #expect(try await service.fileContent(in: running.session, path).path == path.path)
        let totals = try await service.changes(in: running.session, ChangesQuery(scope: .uncommitted, patches: false))
        #expect(totals.scope == .known(.uncommitted))
        #expect(totals.totals == Changes.Totals(files: 3, added: 86, removed: 12))
        #expect(totals.files.allSatisfy { $0.patch == nil })
        #expect(try await service.gitRefs(in: running.session, RefsQuery()).defaultBase == "origin/main")

        let image = Data([1, 2, 3])
        _ = try await service.uploadAttachment("a-1", in: running.session, data: image, mediaType: .png, original: false)
        #expect(try await service.attachment("a-1", in: running.session, original: false).data == image)

        #expect(try await service.environments().environments.count == 3)
        _ = try await service.putEnvironment("preview")
        _ = try await service.setVariable("A", in: "preview", SetVariableRequest(value: "1"))
        _ = try await service.deleteVariable("A", in: "preview")
        _ = try await service.setNetworkSecret("B", in: "preview", .init(value: "v", hosts: ["api.stripe.com"]))
        _ = try await service.deleteNetworkSecret("B", in: "preview")
        try await service.deleteEnvironment("preview")
        #expect(try await service.account().github.login == "sudoanmol")
        #expect(try await service.repositories().repositories.count == Sample.repositories.count)
        #expect(try await service.modelCredential(.anthropic).configured)
        #expect(try await service.setModelCredential(.anthropic, .init(key: "k")).source == .known(.client))
        #expect(try await service.deleteModelCredential(.anthropic).source == .known(.disabled))

        #expect(Set(service.calls.map(\.route)) == Set(SampleRoute.allCases))
    }

    @Test(arguments: SampleRoute.allCases.filter { $0 != .events })
    func anyRouteCanBeMadeToFail(route: SampleRoute) async throws {
        let service = SampleService()
        let at = try ref(service)
        let id = at.session
        service.onNext(route, .fail(.badAnswer(status: 418)))
        let error = await serviceError {
            switch route {
            case .createSession: _ = try await service.createSession(.init(operationId: "o"))
            case .sessions: _ = try await service.sessions(.init())
            case .searchSessions: _ = try await service.searchSessions(.init(query: "a"))
            case .session: _ = try await service.session(id)
            case .updateSession: _ = try await service.updateSession(id, .init(title: "t"))
            case .archiveSession: _ = try await service.archiveSession(id)
            case .unarchiveSession: _ = try await service.unarchiveSession(id)
            case .operation: _ = try await service.operation("o", in: id)
            case .submitMessage: _ = try await service.submitMessage(.init(operationId: "o", mode: .steer, text: "t"), to: at)
            case .cancelRun: _ = try await service.cancelRun(.init(operationId: "o", runId: "r"), in: at)
            case .compact: try await service.compact(.init(), in: at)
            case .rewind: _ = try await service.rewind(.init(operationId: "o", before: "1"), in: at)
            case .snapshot: _ = try await service.snapshot(of: at)
            case .history: _ = try await service.history(of: at, .init())
            case .events: break
            case .answerQuestion: _ = try await service.answerQuestion("q", in: id, .decline)
            case .answerSecretRequest: _ = try await service.answerSecretRequest("s", in: id, .decline)
            case .backgroundOutput: _ = try await service.backgroundOutput(of: "c", in: id, .init())
            case .stopBackgroundCommand: _ = try await service.stopBackgroundCommand("c", in: id)
            case .files: _ = try await service.files(in: id, .init())
            case .searchFiles: _ = try await service.searchFiles(in: id, .init(query: "a"))
            case .fileContent: _ = try await service.fileContent(in: id, .init(path: "a"))
            case .changes: _ = try await service.changes(in: id, .init())
            case .gitRefs: _ = try await service.gitRefs(in: id, .init())
            case .uploadAttachment:
                _ = try await service.uploadAttachment("a", in: id, data: Data(), mediaType: .png, original: false)
            case .attachment: _ = try await service.attachment("a", in: id, original: false)
            case .environments: _ = try await service.environments()
            case .putEnvironment: _ = try await service.putEnvironment("a")
            case .deleteEnvironment: try await service.deleteEnvironment("dev")
            case .setVariable: _ = try await service.setVariable("A", in: "dev", .init(value: "1"))
            case .deleteVariable: _ = try await service.deleteVariable("A", in: "dev")
            case .setNetworkSecret:
                _ = try await service.setNetworkSecret("A", in: "dev", .init(value: "v", hosts: ["a.com"]))
            case .deleteNetworkSecret: _ = try await service.deleteNetworkSecret("A", in: "dev")
            case .account: _ = try await service.account()
            case .repositories: _ = try await service.repositories()
            case .modelCredential: _ = try await service.modelCredential(.anthropic)
            case .setModelCredential: _ = try await service.setModelCredential(.anthropic, .init(key: "k"))
            case .deleteModelCredential: _ = try await service.deleteModelCredential(.anthropic)
            }
        }
        #expect(error == .badAnswer(status: 418))
        #expect(service.calls.map(\.route) == [route])
    }

    @Test func aFailureOnceOrEveryTimeUntilRestored() async throws {
        let service = SampleService()
        service.onEvery(.environments, .fail(.signedOut))
        service.onNext(.environments, .fail(.noAnswer))
        #expect(await serviceError { _ = try await service.environments() } == .noAnswer)
        #expect(await serviceError { _ = try await service.environments() } == .signedOut)
        #expect(await serviceError { _ = try await service.environments() } == .signedOut)
        service.restore(.environments)
        #expect(await serviceError { _ = try await service.environments() } == nil)
    }

    @Test func aHeldCallWaitsForItsRelease() async throws {
        let service = SampleService()
        let gate = service.holdNext(.putEnvironment)
        let call = Task { try await service.putEnvironment("later") }
        await gate.arrived()
        #expect(service.state.environments.count == 3)
        gate.release()
        #expect(try await call.value.name == "later")
        #expect(service.state.environments.count == 4)
    }

    @Test func aCancelledHeldCallThrowsCancellationAndChangesNothing() async {
        let service = SampleService()
        let gate = service.holdNext(.putEnvironment)
        let call = Task { try await service.putEnvironment("never") }
        await gate.arrived()
        call.cancel()
        await #expect(throws: CancellationError.self) { try await call.value }
        #expect(service.state.environments.count == 3)
    }

    @Test func aDelayedCallSleepsFirst() async throws {
        let recorder = SleepRecorder()
        let service = SampleService(sleep: { recorder.sleep($0) })
        service.onEvery(.environments, .delay(.seconds(30)))
        _ = try await service.environments()
        _ = try await service.environments()
        #expect(recorder.durations == [.seconds(30), .seconds(30)])
    }

    @Test func aRetryGetsTheFirstReceiptAndAChangedBodyIsRefused() async throws {
        let service = SampleService()
        let at = try ref(service, "Dark mode for the scoreboard")
        let request = SubmitMessageRequest(operationId: "op", mode: .reject, text: "Again")
        let first = try await service.submitMessage(request, to: at)
        #expect(try await service.submitMessage(request, to: at) == first)
        #expect(try await service.snapshot(of: at).history.entries.count == 4)
        var other = request
        other.text = "Something else"
        #expect(await serviceError { _ = try await service.submitMessage(other, to: at) }?.code == .operationConflict)
        let busy = SubmitMessageRequest(operationId: "op-2", mode: .reject, text: "More")
        #expect(await serviceError { _ = try await service.submitMessage(busy, to: at) }?.code == .sessionBusy)
        let create = CreateSessionRequest(operationId: "new", model: ModelChoice(id: .opus, effort: .medium))
        let created = try await service.createSession(create)
        #expect(try await service.createSession(create).session.id == created.session.id)
    }

    @Test func aMessageNeedsAModelKey() async throws {
        let service = SampleService()
        service.update { $0.modelCredential = Sample.credential(.noKey) }
        let at = try ref(service)
        let error = await serviceError {
            _ = try await service.submitMessage(.init(operationId: "o", mode: .steer, text: "t"), to: at)
        }
        #expect(error?.code == .modelUnavailable)
    }

    @Test func aRewindMovesTheSessionToANewConversation() async throws {
        let service = SampleService()
        let old = try ref(service, "Dark mode for the scoreboard")
        var events = service.events(of: old, resume: .fresh).makeAsyncIterator()
        _ = try await events.next()
        let receipt = try await service.rewind(.init(operationId: "o", before: "2"), in: old)
        let moved = ConversationRef(session: old.session, conversation: receipt.conversationId)
        #expect(session(of: try await events.next())?.activeConversationId == moved.conversation)
        #expect(try await service.snapshot(of: moved).history.entries.map(\.id) == ["1"])
        #expect(try await service.snapshot(of: old).history.entries.count == 3)
        let error = await serviceError {
            _ = try await service.submitMessage(.init(operationId: "p", mode: .steer, text: "t"), to: old)
        }
        #expect(error?.code == .conversationNotActive)
    }

    @Test func pagesHistoryBackwards() async throws {
        var state = SampleState.chats
        state.pageSize = 3
        let service = SampleService(state)
        let at = try ref(service)
        let snapshot = try await service.snapshot(of: at)
        #expect(snapshot.history.entries.map(\.id) == ["2", "3", "4"])
        let older = try await service.history(of: at, PageQuery(cursor: snapshot.history.nextCursor))
        #expect(older.entries.map(\.id) == ["1"])
        #expect(older.nextCursor == nil)
        let other = try ref(service, "Dark mode for the scoreboard")
        let error = await serviceError {
            _ = try await service.history(of: other, PageQuery(cursor: snapshot.history.nextCursor))
        }
        #expect(error?.code == .invalidCursor)
    }
}

/// How the rest of a stream ends: the error it throws, or nil when it just finishes.
nonisolated private func streamError(
    _ events: sending AsyncThrowingStream<StreamMessage, any Error>.Iterator
) async -> ServiceError? {
    var events = events
    do {
        while try await events.next() != nil {}
        return nil
    } catch {
        return error as? ServiceError
    }
}

@Suite(.timeLimit(.minutes(1)))
struct SampleServiceStreamTests {
    @Test func opensWithTheSnapshotAndCarriesWhatIsEmitted() async throws {
        let service = SampleService()
        let at = try ref(service)
        var events = service.events(of: at, resume: .lastEventID("4")).makeAsyncIterator()
        let first = try await events.next()
        #expect(first?.id == "4")
        guard case .snapshot(let snapshot) = first?.event else {
            Issue.record("Expected a snapshot")
            return
        }
        #expect(snapshot.live.tools.count == 1)

        let live = Sample.live("Running the proxy tests.", tools: [])
        service.emit(.live(live), to: at)
        #expect(try await events.next() == StreamMessage(id: nil, event: .live(live)))

        let reply = Sample.assistant("Done.", id: "5")
        service.commit([reply], to: at)
        let committed = try await events.next()
        #expect(committed == StreamMessage(id: "5", event: .entries(.init(after: "4", entries: [reply]))))

        let done = try service.chat("Retry Git proxy pushes on 429").changing { $0.run = .completed("run-retry") }
        service.emit(.session(done), to: at)
        #expect(session(of: try await events.next())?.run == .completed("run-retry"))
        // A later read agrees with what was emitted.
        let read = try await service.snapshot(of: at)
        #expect(read.session == done)
        #expect(read.history.entries.last == reply)
        #expect(read.live == live)
    }

    @Test func aMutationPushesTheSession() async throws {
        let service = SampleService()
        let at = try ref(service)
        var events = service.events(of: at, resume: .fresh).makeAsyncIterator()
        _ = try await events.next()
        _ = try await service.updateSession(at.session, .init(title: "Renamed"))
        #expect(session(of: try await events.next())?.title == "Renamed")
    }

    @Test func dropEndsTheStreamsAsALostConnection() async throws {
        let service = SampleService()
        let at = try ref(service)
        var first = service.events(of: at, resume: .fresh).makeAsyncIterator()
        var second = service.events(of: at, resume: .after("4")).makeAsyncIterator()
        _ = try await first.next()
        _ = try await second.next()
        #expect(service.openStreams(to: at) == 2)
        service.drop(at)
        let firstError = await streamError(first)
        #expect(firstError == ServiceError.noAnswer)
        let secondError = await streamError(second)
        #expect(secondError == ServiceError.noAnswer)
        #expect(service.openStreams(to: at) == 0)
        #expect(service.calls == [.events(at, .fresh), .events(at, .after("4"))])
    }

    @Test func aStreamCanFailOrBeHeld() async throws {
        let service = SampleService()
        let at = try ref(service)
        service.onNext(.events, .fail(.signedOut))
        let refused = service.events(of: at, resume: .fresh).makeAsyncIterator()
        let refusedError = await streamError(refused)
        #expect(refusedError == ServiceError.signedOut)

        let gate = service.holdNext(.events)
        var held = service.events(of: at, resume: .fresh).makeAsyncIterator()
        await gate.arrived()
        #expect(service.openStreams(to: at) == 0)
        gate.release()
        #expect(try await held.next()?.id == "4")
    }

    @Test func anUnknownConversationFails() async throws {
        let service = SampleService()
        let at = ConversationRef(session: try ref(service).session, conversation: "9")
        let events = service.events(of: at, resume: .fresh).makeAsyncIterator()
        let eventsError = await streamError(events)
        #expect(eventsError == .refusal(.conversationNotFound))
    }
}

@Suite struct SampleDataTests {
    /// A value that survives the app's coder is one the protocol can carry.
    private func roundTrips<T: Codable & Equatable>(_ value: T) throws {
        let decoded = try JSONDecoder.cloudSWE.decode(T.self, from: JSONEncoder.cloudSWE.encode(value))
        #expect(decoded == value)
    }

    @Test func buildersMakeValidProtocolValues() throws {
        try roundTrips(Sample.session(todos: Sample.todos, backgroundCommands: Sample.backgroundCommands))
        try roundTrips(Sample.summary())
        try roundTrips(Sample.user())
        try roundTrips(Sample.assistant(reasoning: "Why"))
        for outcome in Sample.outcomes { try roundTrips(Sample.tool(outcome: outcome)) }
        try roundTrips(Sample.live("Working"))
        try roundTrips(Sample.question())
        try roundTrips(Sample.secretRequest(state: .provided))
        try roundTrips(Sample.environment())
        try roundTrips(Sample.directory())
        try roundTrips(Sample.fileContent(kind: .tooLarge(limit: FileLimits.textBytes)))
        try roundTrips(Sample.changes())
        try roundTrips(Sample.gitRefs())
        try roundTrips(Sample.backgroundOutput())
    }

    @Test func thereIsAToolEntryForEveryOutcome() {
        let kinds = Sample.outcomes.compactMap { String(describing: $0).split(separator: "(").first.map(String.init) }
        #expect(kinds == ["unavailable", "pending", "running", "succeeded", "failed", "interrupted", "uncertain"])
    }

    @Test func idsAndDatesAreFixed() {
        #expect(Sample.uuid(1) == "00000000-0000-4000-8000-000000000001")
        #expect(Sample.summary(title: "A").id == Sample.session(title: "A").id)
        #expect(Sample.summary(title: "A").id != Sample.summary(title: "B").id)
        let parts = Calendar(identifier: .gregorian).dateComponents([.weekday, .hour, .minute], from: Sample.now)
        #expect((parts.weekday, parts.hour, parts.minute) == (4, 9, 41))
        #expect(SampleState.chats.sessions == SampleState.chats.sessions)
    }

    @Test(arguments: [SampleState.chats, .inbox, .search])
    func theBoardsRowsAgreeWithTheirSessions(state: SampleState) throws {
        #expect(Set(state.summaries.map(\.id)).count == state.summaries.count)
        for row in state.summaries {
            let session = try state.session(row.id)
            #expect(row == row.updated(from: session))
            #expect(Set(session.questions.map(\.id)).count == session.questions.count)
        }
    }

    @Test func aRowWithoutASessionGetsOne() async throws {
        var state = SampleState()
        state.summaries = [Sample.summary(title: "Only a row", openRequests: 2)]
        let service = SampleService(state)
        let renamed = try await service.updateSession(state.summaries[0].id, .init(title: "Still two"))
        #expect(renamed.pendingRequests.count == 2)
        #expect(service.state.summaries[0].openRequests == 2)
    }
}
