#if DEBUG
import SwiftUI

extension GalleryCatalog {
    private typealias S = TranscriptSamples

    static var transcript: [GalleryEntry] {
        [
            GalleryEntry("chat-menu", state: "renaming") {
                GalleryChat(S.darkSession(), S.darkEntries(), play: { rig in
                    rig.chat.renaming = ChatRename(rig.chat.id, title: S.darkSession().title)
                })
            },
            GalleryEntry("chat", state: "running") {
                GalleryChat(S.retrySession(), S.retryEntries())
            },
            GalleryEntry("chat", state: "thinking") {
                GalleryChat(
                    S.retrySession(), S.retryEntries(last: .succeeded(output: Sample.testOutput)), live: S.thinkingLive)
            },
            GalleryEntry("chat", state: "thought-open") {
                GalleryChat(S.retrySession(), S.retryEntries(), expanded: ["t-2"])
            },
            GalleryEntry("chat", state: "group-open") {
                GalleryChat(S.retrySession(), S.retryEntries(), expanded: ["g-toolu_3"])
            },
            GalleryEntry("chat", state: "fold-open") {
                GalleryChat(S.retrySession(run: .completed("run-retry")), S.retryDone, expanded: ["fold-1"])
            },
            GalleryEntry("chat", state: "stopped") {
                GalleryChat(
                    S.retrySession(run: .cancelled("run-retry")),
                    S.retryEntries(last: .interrupted(.init(reason: "cancelled", output: nil))))
            },
            GalleryEntry("chat", state: "done") {
                GalleryChat(S.darkSession(), S.darkEntries())
            },
            GalleryEntry("chat", state: "question-answered") {
                GalleryChat(S.flakySession, S.flakyEntries)
            },
            GalleryEntry("chat", state: "subagents") {
                GalleryChat(S.subagentSession, S.subagentEntries, expanded: ["u-6"])
            },
            GalleryEntry("chat", state: "todos") {
                SheetSample {
                    TodosSheet(store: ConversationStore(snapshot: S.snapshot(S.retrySession(), S.retryEntries())))
                }
            },
            GalleryEntry("chat", state: "edit") {
                GalleryChat(S.darkSession(), S.darkEntries() + S.darkFollowUp, prepare: edit)
            },
            GalleryEntry("chat", state: "edit-confirm") {
                GalleryChat(S.darkSession(), S.darkEntries() + S.darkFollowUp, play: { rig in
                    edit(rig)
                    rig.chat.composer.isConfirmingEdit = true
                })
            },
            GalleryEntry("chat", state: "failed-overloaded") {
                GalleryChat(S.darkSession(run: failure(.overloaded)), S.darkEntries(reply: false))
            },
            GalleryEntry("chat", state: "failed-key") {
                GalleryChat(S.darkSession(run: failure(.auth)), S.darkEntries(reply: false))
            },
            GalleryEntry("chat", state: "refused") {
                GalleryChat(S.darkSession(run: failure(.refused)), S.darkEntries(reply: false))
            },
            GalleryEntry("chat", state: "retrying") {
                GalleryChat(S.retrySession(run: retrying), S.retryEntries())
            },
            GalleryEntry("chat", state: "waiting-subagents") {
                GalleryChat(
                    S.darkSession(run: .waiting(.init(runId: "run-dark", for: Open(.subagents)))), S.darkEntries())
            },
            GalleryEntry("chat", state: "waiting-command") {
                GalleryChat(
                    S.commandSession(run: .waiting(.init(runId: "run-train", for: Open(.command)))), S.commandEntries,
                    expanded: ["u-4"])
            },
            GalleryEntry("chat", state: "compacting") {
                GalleryChat(S.retrySession(compaction: CompactionState()), S.retryEntries())
            },
            GalleryEntry("chat", state: "compacted") {
                GalleryChat(S.darkSession(), S.darkEntries() + [S.compactionMarker] + S.darkFollowUp)
            },
            GalleryEntry("chat", state: "compaction-failed") {
                GalleryChat(S.darkSession(compactionFailure: CompactionFailure()), S.darkEntries())
            },
            GalleryEntry("chat", state: "outcome-unknown") {
                let reason = "The sandbox restarted."
                return GalleryChat(
                    S.retrySession(
                        run: .uncertain(.init(runId: "run-retry", operationId: "op-retry", reason: reason))),
                    S.retryEntries(last: .uncertain(.init(operationId: "op-push", reason: reason, output: nil))))
            },
            GalleryEntry("chat", state: "steer-waiting") {
                GalleryChat(S.retrySession(pending: [S.steer]), S.retryEntries())
            },
            GalleryEntry("chat", state: "steers-together") {
                GalleryChat(S.retrySession(pending: [S.steer, S.secondSteer]), S.retryEntries())
            },
            GalleryEntry("chat", state: "steer-read") {
                GalleryChat(S.retrySession(), S.retryEntries() + [S.steerEntry])
            },
            GalleryEntry("chat", state: "steer-read-finished") {
                GalleryChat(S.retrySession(run: .completed("run-retry")), S.steeredEntries())
            },
            GalleryEntry("chat", state: "sandbox-starting") {
                GalleryChat(
                    S.retrySession(workspace: .starting), [Sample.user(id: "1", at: S.retryStart)],
                    live: Sample.live("Running the proxy tests now."))
            },
            GalleryEntry("chat", state: "waiting-for-starts") {
                GalleryChat(
                    S.retrySession(workspace: .waiting, wait: Sample.waitForStarts), [Sample.user(id: "1", at: S.retryStart)],
                    live: Sample.live("Running the proxy tests now."))
            },
            GalleryEntry("chat", state: "loading") {
                GalleryChat { _ = $0.service.holdNext(.events) }
            },
            GalleryEntry("chat", state: "failed") {
                GalleryChat { $0.service.onEvery(.events, .fail(.noAnswer)) }
            },
            GalleryEntry("chat", state: "streaming") {
                GalleryChat(play: stream)
            },
            GalleryEntry("chat", state: "stream-refused") {
                GalleryChat(play: refuse)
            },
        ]
    }

    private static func failure(_ code: RunFailureCode) -> RunState {
        Sample.failure(code, message: "", run: "run-dark")
    }

    private static var retrying: RunState {
        .retrying(
            .init(
                runId: "run-retry", code: Open(.rateLimited), message: "",
                nextAttemptAt: Sample.now.addingTimeInterval(24)))
    }

    /// The first message in the composer, being edited.
    private static func edit(_ rig: GalleryRig) {
        rig.chat.composer.beginEditing(
            entry: "1", text: "Add a dark mode to the scoreboard that follows the system setting, with a manual override.",
            laterMessages: 3, in: rig.chat.id)
    }

    /// Grows a long reply the way the server does: the whole text so far, about every 100 ms.
    private static func stream(_ rig: GalleryRig) async {
        let reply = TranscriptSamples.longReply
        var end = reply.startIndex
        while end < reply.endIndex, !Task.isCancelled {
            end = reply.index(end, offsetBy: 14, limitedBy: reply.endIndex) ?? reply.endIndex
            rig.service.emit(.live(Sample.live(String(reply[..<end]), tools: [])), to: SampleState.retryConversation)
            try? await Task.sleep(for: .milliseconds(100))
        }
    }

    /// Refuses every later connection the way a deleted chat's does, and drops this one.
    private static func refuse(_ rig: GalleryRig) {
        rig.service.onEvery(.events, .fail(.refusal(.sessionNotFound)))
        rig.service.drop(SampleState.retryConversation)
    }
}

/// A sample account with one chat open.
final class GalleryRig {
    let service = SampleService(.chats)
    let app: AppModel
    let chat: ChatModel

    /// - Parameter entries: what `session` holds; without them, what the sample account has for it.
    init(_ session: Session, _ entries: [Entry], live: LiveState) {
        service.update { state in
            guard !entries.isEmpty else { return state.store(session) }
            state.add(session, entries: entries)
            state.live[ConversationRef(session: session.id, conversation: session.activeConversationId)] = live
        }
        app = .sample(service)
        chat = app.chat(session.id)
    }
}

/// The app's own chat screen on sample data, at the sample's time.
struct GalleryChat: View {
    private let play: (GalleryRig) async -> Void
    @State private var rig: GalleryRig

    /// - Parameters:
    ///   - expanded: the rows open in place.
    ///   - prepare: sets the service or the chat up before the chat opens.
    ///   - play: what happens once the transcript is on screen. The first draw of it rebuilds the dock, which ends a
    ///     voice message and wipes a typed key, as leaving the chat does.
    init(
        _ session: Session = SampleState.retryChat, _ entries: [Entry] = [], live: LiveState = .idle,
        expanded: Set<String> = [], prepare: (GalleryRig) -> Void = { _ in },
        play: @escaping (GalleryRig) async -> Void = { _ in }
    ) {
        let rig = GalleryRig(session, entries, live: live)
        rig.chat.place = TranscriptPlace(expanded: expanded)
        prepare(rig)
        self.play = play
        _rig = State(initialValue: rig)
    }

    var body: some View {
        ChatHost(app: rig.app, chat: rig.chat, clock: { Sample.now })
            .environment(rig.app.navigator)
            // The composer names its model from it.
            .task { await rig.app.catalogue.answer.refresh() }
            .task {
                while rig.chat.store?.isBlank != false, !Task.isCancelled {
                    try? await Task.sleep(for: .milliseconds(20))
                }
                try? await Task.sleep(for: .milliseconds(300))
                await play(rig)
            }
    }
}
#endif
