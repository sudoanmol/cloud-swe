import Foundation

/// Turns what a `ConversationStore` holds into the chat screen's rows. Pure, so the rules are tested without a view.
///
/// The transcript is read as turns: a message the person sent and everything up to the next one that starts a turn. A
/// message steered into the running turn (`Entry.Message.Sent.steered`) doesn't start one: it starts a new part of
/// the same turn. A turn that is still going shows every step of every part, so nothing above a steer folds when the
/// model reads it. A finished turn folds each part's steps into "Worked for 6m 12s · 14 steps" and shows the part's
/// final reply, with the steer that starts the next part between them. A compaction marker (`pi.compaction`) ends a
/// turn and draws "Earlier messages summarised".
nonisolated enum TranscriptLayout {
    private enum Segment {
        /// A turn in parts: the first starts at the person's message, each later one at a steer.
        case turn([[Entry]])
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
        var builder = TranscriptBuilder(questions: session?.questions ?? [], expanded: expanded)

        for (index, segment) in segments.enumerated() {
            switch segment {
            case .summarised(let entry):
                builder.append(.summarised, id: "s-\(entry.id.rawValue)", entry: entry.id)
            case .turn(let parts):
                if expandsLastTurn && index == lastTurn {
                    builder.expanded(parts, live: live, committed: Set(entries.compactMap(\.toolActivity?.id)))
                } else {
                    for part in parts { builder.collapsed(part) }
                }
            }
        }

        // The whole turn, steers and all, so the clock doesn't start again when the model reads one.
        let turnStart = lastTurn.flatMap { index -> Date? in
            if case .turn(let parts) = segments[index] { WorkLogLayout.clockStart(of: parts.flatMap(\.self)) } else { nil }
        }
        // Before the first turn there is no turn to hold the live layer: it stands alone.
        if expandsLastTurn && lastTurn == nil {
            builder.expanded([], live: live, committed: [])
        }
        let arrived = Set(entries.compactMap { $0.sent?.operationId })
        for steer in steers where !arrived.contains(steer.operationId) {
            guard let badge = steer.badge(isActive: expandsLastTurn) else { continue }
            builder.waiting(steer, badge: badge)
        }
        if let session {
            if expandsLastTurn || session.compaction != nil,
                let line = statusLine(session: session, live: live, since: turnStart ?? live.message?.createdAt)
            {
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

    static func statusLine(session: Session, live: LiveState, since start: Date?) -> TranscriptRow.StatusLine? {
        if session.compaction != nil { return .compacting }
        switch session.run {
        case .retrying(let retrying): return .retrying(retrying.code, at: retrying.nextAttemptAt)
        case .uncertain: return .checking
        case .cancelling: return .stopping
        default: break
        }
        if live.tools.contains(where: \.isUncertain) { return .checking }
        if session.workspace.state.known == .starting { return .starting }
        return .working(since: start ?? session.updatedAt)
    }

    /// The parts of a chat's turns, oldest first, split the way the transcript folds them: a part starts at each
    /// message the person sent that isn't a question's answer, steered in or not, and a compaction marker ends one
    /// (and is in none). The work log reads them from here too, so its header always says what the transcript's
    /// "Worked for" line for the same part says.
    static func turns(_ entries: [Entry]) -> [[Entry]] {
        split(entries).flatMap { segment -> [[Entry]] in
            if case .turn(let parts) = segment { parts } else { [] }
        }
    }

    private static func split(_ entries: [Entry]) -> [Segment] {
        var segments: [Segment] = []
        var parts: [[Entry]] = []
        var part: [Entry] = []
        func closePart() {
            if !part.isEmpty { parts.append(part) }
            part = []
        }
        func close() {
            closePart()
            if !parts.isEmpty { segments.append(.turn(parts)) }
            parts = []
        }
        for entry in entries {
            if case .native(let native) = entry.body, native.nativeKind == "pi.compaction" {
                close()
                segments.append(.summarised(entry))
                continue
            }
            if entry.personText != nil, !entry.isServerWritten {
                if entry.sent?.steered == true { closePart() } else { close() }
            }
            part.append(entry)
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
