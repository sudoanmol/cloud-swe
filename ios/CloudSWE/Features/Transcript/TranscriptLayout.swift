import Foundation

/// Turns what a `ConversationStore` holds into the chat screen's rows. Pure, so the rules are tested without a view.
///
/// The transcript is read as turns: a message the person sent and everything up to the next one, as T3 Code reads its
/// feed. Only the person's messages and the agent's answers are content; everything the agent did is quiet work rows
/// (`TranscriptBuilder`). A turn that is still going shows all of it. A finished turn folds its work into "Worked for
/// 2m 14s", which opens in place, and shows its answer. A message the server marked steered into the running turn
/// (`Entry.Message.Sent.steered`) stays in it. A compaction marker (`pi.compaction`) ends a turn and draws "Earlier
/// messages summarised".
nonisolated enum TranscriptLayout {
    private enum Segment {
        case turn([Entry])
        case summarised(Entry)
    }

    /// - Parameters:
    ///   - steers: messages sent into a running turn that the phone shows before their entries. One without its entry
    ///     yet is a bubble after the live rows. Its entry, found by operation ID, takes its place: under the same row
    ///     ID with the "Steer" badge when the server marked it steered.
    ///   - expanded: the IDs of the rows the person opened in place.
    static func rows(
        entries: [Entry], live: LiveState, session: Session?, steers: [TranscriptSteer] = [],
        expanded: Set<String> = []
    ) -> [TranscriptRow] {
        let segments = split(entries)
        let expandsLastTurn = isActive(session: session, live: live)
        let lastTurn = segments.lastIndex { if case .turn = $0 { true } else { false } }
        let turnStart = lastTurn.flatMap { index -> Date? in
            if case .turn(let turn) = segments[index] { TranscriptTiming.clockStart(of: turn) } else { nil }
        }
        var builder = TranscriptBuilder(questions: session?.questions ?? [], expanded: expanded)

        for (index, segment) in segments.enumerated() {
            switch segment {
            case .summarised(let entry):
                builder.append(.summarised, id: "s-\(entry.id.rawValue)", entry: entry.id)
            case .turn(let turn):
                if expandsLastTurn && index == lastTurn {
                    builder.expanded(
                        turn, live: live, committed: Set(entries.compactMap(\.toolActivity?.id)), since: turnStart)
                } else {
                    let stopped = index == lastTurn && session?.run.isCancelled == true
                    builder.folded(turn, stopped: stopped)
                }
            }
        }

        // Before the first turn there is no turn to hold the live layer: it stands alone.
        if expandsLastTurn && lastTurn == nil {
            builder.expanded([], live: live, committed: [], since: nil)
        }
        let arrived = Set(entries.compactMap { $0.sent?.operationId })
        for steer in steers where !arrived.contains(steer.operationId) {
            guard let badge = steer.badge(isActive: expandsLastTurn) else { continue }
            builder.waiting(steer, badge: badge)
        }
        if let session {
            // "Thinking" only when the bottom of the chat shows nothing at work: a steer waiting under a running call
            // still gets it.
            let line = statusLine(session: session, live: live)
            if expandsLastTurn || session.compaction != nil, line != .thinking || builder.rows.last?.isLive != true {
                builder.append(.status(line), id: "status", entry: nil)
            }
            if case .failed(let failure) = session.run {
                builder.append(.failure(TranscriptRow.RunFailure(failure)), id: "failure-\(failure.runId.rawValue)",
                    entry: nil)
            }
        }
        return club(builder.rows)
    }

    /// Steers the model reads together sit together, as messages sent one after another do in a messenger: each
    /// bubble but the last leaves its badge to the next, when the two are in a row and their badges would say the
    /// same.
    private static func club(_ rows: [TranscriptRow]) -> [TranscriptRow] {
        var rows = rows
        for index in rows.indices.dropLast() {
            guard let steer = rows[index].steer, rows[index + 1].steer == steer else { continue }
            rows[index].joinsNextSteer = true
        }
        return rows
    }

    /// What "Try again" on a failed run sends: the person's own message that started it, its text and its images, as
    /// a new message under a new operation ID. There is no retry route, and the failed run's message was admitted and
    /// ended, so sending it again is a new message, not a repeat of the old request. The images are named by their
    /// IDs again: the server keeps an image a message named for the session's life, so nothing is uploaded.
    ///
    /// Only the newest user-role entry counts. When the server wrote it (a question's answer, or a secret request's
    /// outcome) that is what started the failed run, and resending an older instruction would repeat finished work:
    /// nil then, and the caller sends "Try again." instead. Nil too when the person wrote nothing.
    static func retryMessage(in entries: [Entry]) -> RetryMessage? {
        guard let entry = entries.last(where: { $0.personText != nil }),
            case .message(let message) = entry.body, let text = entry.personText,
            !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
            !QuestionAnswers.isAnswer(text), !SecretRequestOutcomes.isOutcome(text)
        else { return nil }
        let images = message.content.compactMap { block -> AttachmentID? in
            if case .image(let image) = block { image.attachmentId } else { nil }
        }
        return RetryMessage(text: text, images: images)
    }

    /// A run is going, or the live layer holds something: the last turn shows its steps.
    static func isActive(session: Session?, live: LiveState) -> Bool {
        if live.message != nil || !live.tools.isEmpty { return true }
        switch session?.run {
        case .running, .cancelling, .retrying, .uncertain: return true
        default: return false
        }
    }

    static func statusLine(session: Session, live: LiveState) -> TranscriptRow.StatusLine {
        if session.compaction != nil { return .compacting }
        switch session.run {
        case .retrying(let retrying): return .retrying(retrying.code, at: retrying.nextAttemptAt)
        case .uncertain: return .checking
        case .cancelling: return .stopping
        default: break
        }
        if live.tools.contains(where: \.isUncertain) { return .checking }
        if session.workspace.state.known == .starting { return .starting }
        return .thinking
    }

    /// The turns of a chat, oldest first: a new turn starts at each message the person sent that isn't a question's
    /// answer or a steer into the turn going, and a compaction marker ends one (and is in none).
    private static func split(_ entries: [Entry]) -> [Segment] {
        var segments: [Segment] = []
        var turn: [Entry] = []
        func close() {
            if !turn.isEmpty { segments.append(.turn(turn)) }
            turn = []
        }
        for entry in entries {
            if case .native(let native) = entry.body, native.nativeKind == "pi.compaction" {
                close()
                segments.append(.summarised(entry))
                continue
            }
            if entry.personText != nil, !entry.isServerWritten, entry.sent?.steered != true { close() }
            turn.append(entry)
        }
        close()
        return segments
    }
}

/// A message to send again: its text and the images it named.
nonisolated struct RetryMessage: Hashable, Sendable {
    let text: String
    let images: [AttachmentID]
}

nonisolated fileprivate extension ToolActivity {
    var isUncertain: Bool {
        if case .uncertain = outcome { true } else { false }
    }
}

nonisolated fileprivate extension TranscriptRow {
    /// Already says the model is at work: a reply streaming, or a thought or call running.
    var isLive: Bool {
        switch content {
        case .reply: entry == nil
        case .thought(let thought): thought.isLive
        case .tool(let call): call.isLive
        case .group(let group): group.isLive
        default: false
        }
    }
}

nonisolated fileprivate extension RunState {
    var isCancelled: Bool {
        if case .cancelled = self { true } else { false }
    }
}
