import SwiftUI

extension GalleryCatalog {
    /// The gallery entries this folder owns. One per screen and state.
    static var transcript: [GalleryEntry] {
        #if DEBUG
        TranscriptGallery.entries
        #else
        []
        #endif
    }
}

#if DEBUG
private enum TranscriptGallery {
    typealias S = TranscriptSamples

    static var entries: [GalleryEntry] {
        [
            GalleryEntry("chat", state: "running", title: "Chat running") {
                GalleryChat(S.snapshot(S.retrySession(), S.retryEntries()))
            },
            GalleryEntry("chat", state: "thinking", title: "Thinking, streaming") {
                GalleryChat(
                    S.snapshot(
                        S.retrySession(), S.retryEntries(last: .succeeded(output: Sample.testOutput)),
                        live: S.thinkingLive))
            },
            GalleryEntry("chat", state: "thought-open", title: "A thought opened") {
                GalleryChat(S.snapshot(S.retrySession(), S.retryEntries()), expanded: ["t-2"])
            },
            GalleryEntry("chat", state: "group-open", title: "A group of calls opened") {
                GalleryChat(S.snapshot(S.retrySession(), S.retryEntries()), expanded: ["g-toolu_3"])
            },
            GalleryEntry("chat", state: "fold-open", title: "A finished turn's work opened") {
                GalleryChat(S.snapshot(S.retrySession(run: .completed("run-retry")), S.retryDone), expanded: ["fold-1"])
            },
            GalleryEntry("chat", state: "stopped", title: "Stopped") {
                GalleryChat(
                    S.snapshot(
                        S.retrySession(run: .cancelled("run-retry")),
                        S.retryEntries(last: .interrupted(.init(reason: "cancelled", output: nil)))))
            },
            GalleryEntry("chat", state: "done", title: "Chat done") {
                GalleryChat(S.snapshot(S.darkSession(), S.darkEntries()))
            },
            GalleryEntry("chat", state: "question-answered", title: "Question answered") {
                GalleryChat(S.snapshot(S.flakySession, S.flakyEntries))
            },
            GalleryEntry("chat", state: "todos", title: "To-dos") {
                GalleryTodos(store: ConversationStore(snapshot: S.snapshot(S.retrySession(), S.retryEntries())))
            },
            GalleryEntry("chat", state: "message-menu", title: "Message menu") {
                GalleryChat(S.snapshot(S.darkSession(), S.darkEntries() + S.darkFollowUp))
            },
            GalleryEntry("chat", state: "edit", title: "Edit message") {
                GalleryChat(S.snapshot(S.darkSession(), S.darkEntries() + S.darkFollowUp), editing: "1")
            },
            GalleryEntry("chat", state: "edit-confirm", title: "Edit confirm") {
                GalleryChat(
                    S.snapshot(S.darkSession(), S.darkEntries() + S.darkFollowUp), editing: "1", confirming: true)
            },
            GalleryEntry("chat", state: "failed-overloaded", title: "Run failed") {
                GalleryChat(S.snapshot(S.darkSession(run: failure(.overloaded)), S.darkEntries(reply: false)))
            },
            GalleryEntry("chat", state: "failed-key", title: "Run failed, needs you") {
                GalleryChat(S.snapshot(S.darkSession(run: failure(.auth)), S.darkEntries(reply: false)))
            },
            GalleryEntry("chat", state: "refused", title: "Model refused") {
                GalleryChat(S.snapshot(S.darkSession(run: failure(.refused)), S.darkEntries(reply: false)))
            },
            GalleryEntry("chat", state: "retrying", title: "Retrying") {
                GalleryChat(S.snapshot(S.retrySession(run: retrying), S.retryEntries()))
            },
            GalleryEntry("chat", state: "compacting", title: "Compacting") {
                GalleryChat(
                    S.snapshot(
                        S.retrySession(
                            compaction: CompactionState(
                                reason: Open(.threshold), blocking: true, attempt: 1, nextAttemptAt: nil)),
                        S.retryEntries()))
            },
            GalleryEntry("chat", state: "compacted", title: "Compacted") {
                GalleryChat(
                    S.snapshot(S.darkSession(), S.darkEntries() + [S.compactionMarker] + S.darkFollowUp))
            },
            GalleryEntry("chat", state: "compaction-failed", title: "Compaction failed") {
                GalleryChat(
                    S.snapshot(
                        S.darkSession(
                            compactionFailure: CompactionFailure(
                                reason: Open(.threshold), code: Open(.overloaded),
                                message: "The summary request failed.")),
                        S.darkEntries()))
            },
            GalleryEntry("chat", state: "outcome-unknown", title: "Outcome unknown") {
                GalleryChat(
                    S.snapshot(
                        S.retrySession(
                            run: .uncertain(
                                .init(runId: "run-retry", operationId: "op-retry", reason: "The sandbox restarted."))),
                        S.retryEntries(
                            last: .uncertain(
                                .init(operationId: "op-push", reason: "The sandbox restarted.", output: nil))))
                )
            },
            GalleryEntry("chat", state: "steer-waiting", title: "Steer waiting to be read") {
                GalleryChat(S.snapshot(S.retrySession(pending: [S.steer]), S.retryEntries()))
            },
            GalleryEntry("chat", state: "steers-together", title: "Two steers waiting, clubbed") {
                GalleryChat(S.snapshot(S.retrySession(pending: [S.steer, S.secondSteer]), S.retryEntries()))
            },
            GalleryEntry("chat", state: "steer-read", title: "Steer read while the run works") {
                GalleryChat(S.snapshot(S.retrySession(), S.retryEntries() + [S.steerEntry]))
            },
            GalleryEntry("chat", state: "steer-read-finished", title: "Steer read, run finished") {
                GalleryChat(S.snapshot(S.retrySession(run: .completed("run-retry")), S.steeredEntries()))
            },
            GalleryEntry("chat", state: "sandbox-starting", title: "Sandbox starting") {
                GalleryChat(
                    S.snapshot(S.retrySession(workspace: .starting), [Sample.user(id: "1", at: S.retryStart)]))
            },
            GalleryEntry("chat", state: "loading", title: "Chat running") {
                GalleryChat(feed: .loading)
            },
            GalleryEntry("chat", state: "failed", title: "Chat running") {
                GalleryChat(feed: .unreachable)
            },
            GalleryEntry("chat", state: "streaming", title: "Chat running") {
                GalleryChat(feed: .streaming)
            },
            GalleryEntry("chat", state: "stream-refused", title: "Chat running") {
                GalleryChat(feed: .refusedLater)
            },
        ]
    }

    static func failure(_ code: RunFailureCode) -> RunState {
        Sample.failure(code, message: "", run: "run-dark")
    }

    static var retrying: RunState {
        .retrying(
            .init(
                runId: "run-retry", code: Open(.rateLimited), message: "",
                nextAttemptAt: Sample.now.addingTimeInterval(24)))
    }
}

/// The chat on a sample: a fixed snapshot, or a live store whose stream never opens or never answers.
private struct GalleryChat: View {
    enum Feed {
        case loading, unreachable, streaming
        /// Opens, then the chat is deleted elsewhere: the next connection is refused with the transcript on screen.
        case refusedLater
    }

    @State private var store: ConversationStore
    @State private var service: SampleService
    @State private var outbox: Outbox
    @State private var composer: ComposerModel
    private var expanded: Set<String> = []
    private var isStreaming = false
    private var refusesLater = false

    /// `expanded` are the rows open in place.
    init(
        _ snapshot: Snapshot, editing target: EntryID? = nil, confirming: Bool = false, expanded: Set<String> = []
    ) {
        self.expanded = expanded
        let service = SampleService(.chats)
        let store = ConversationStore(snapshot: snapshot)
        let outbox = Self.outbox(service)
        let composer = Self.composer(for: snapshot.session.id, outbox, service)
        if let target, let text = snapshot.history.entries.first(where: { $0.id == target }).flatMap(Self.text) {
            composer.beginEditing(target, text: text, in: store)
            composer.isConfirmingEdit = confirming
        }
        _store = State(initialValue: store)
        _service = State(initialValue: service)
        _outbox = State(initialValue: outbox)
        _composer = State(initialValue: composer)
    }

    init(feed: Feed) {
        let service = SampleService(.chats)
        switch feed {
        case .loading:
            _ = service.holdNext(.events)
        case .unreachable:
            service.onEvery(.events, .fail(.noAnswer))
            service.onEvery(.snapshot, .fail(.noAnswer))
        case .streaming:
            isStreaming = true
        case .refusedLater:
            refusesLater = true
        }
        let outbox = Self.outbox(service)
        _store = State(initialValue: ConversationStore(feed: service, conversation: SampleState.retryConversation))
        _service = State(initialValue: service)
        _outbox = State(initialValue: outbox)
        _composer = State(
            initialValue: Self.composer(for: SampleState.retryConversation.session, outbox, service))
    }

    var body: some View {
        let context = store.session.map(ComposerContext.init(session:)) ?? ComposerContext()
        return ChatScreen(
            store: store, service: service, editing: composer.edit?.entry,
            beginEdit: { entry, text in composer.beginEditing(entry, text: text, in: store) },
            send: { message, conversation in
                // After a failed run the chat is idle, so the message starts a run; a busy chat says so.
                _ = try await outbox.send(
                    SubmitMessageRequest(
                        operationId: .random(), mode: .reject, text: message.text,
                        attachments: message.images.isEmpty ? nil : message.images),
                    to: conversation)
            },
            quote: { _ in }, steering: composer.steering(in: context), clock: { Sample.now },
            place: TranscriptPlace(expanded: expanded),
            composer: {
                ComposerView(model: composer, context: context, modelName: "Opus 5.5", modelEffort: "Medium")
            },
            requests: { EmptyView() }, menu: { Button("Rename") {} }
        )
        .task {
            if isStreaming { await stream() }
            if refusesLater { await refuse() }
        }
    }

    /// Grows a long reply the way the server does: the whole text so far, about every 100 ms.
    private func stream() async {
        let reply = TranscriptSamples.longReply
        var end = reply.startIndex
        while end < reply.endIndex, !Task.isCancelled {
            end = reply.index(end, offsetBy: 14, limitedBy: reply.endIndex) ?? reply.endIndex
            service.emit(.live(Sample.live(String(reply[..<end]), tools: [])), to: SampleState.retryConversation)
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// Lets the transcript load, then refuses every later connection the way a deleted chat's does, and drops this one.
    private func refuse() async {
        try? await Task.sleep(for: .seconds(1))
        service.onEvery(
            .events,
            .fail(.api(code: .known(.sessionNotFound), message: "That session doesn't exist. It may have been removed.",
                status: 404)))
        service.drop(SampleState.retryConversation)
    }

    private static func outbox(_ service: SampleService) -> Outbox {
        Outbox(
            service: service,
            directory: FileManager.default.temporaryDirectory.appending(path: "gallery-outbox-\(UUID().uuidString)"))
    }

    private static func composer(for session: SessionID, _ outbox: Outbox, _ service: SampleService) -> ComposerModel {
        ComposerModel(
            key: .session(session), drafts: ComposerDrafts(), target: .chat(outbox: outbox, service: service),
            makeTranscriber: { ScriptedTranscriber([], final: "") })
    }

    private static func text(_ entry: Entry) -> String? {
        guard case .message(let message) = entry.body else { return nil }
        return message.content.compactMap { if case .text(let text) = $0 { text } else { nil } }.joined()
    }
}

/// The to-do sheet, open over a plain background as the app shell would present it.
private struct GalleryTodos: View {
    let store: ConversationStore

    var body: some View {
        DSColor.background
            .ignoresSafeArea()
            .sheet(isPresented: .constant(true)) { TodosSheet(store: store) }
    }
}
#endif
