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
    /// A stretch of a chat's entries, by where it sits in them.
    enum Segment: Equatable {
        case turn(Range<Int>)
        /// A compaction marker, by its index.
        case summarised(Int)
    }

    /// The rows for these values, built from nothing. The chat screen keeps a `TranscriptRows` instead, which
    /// builds the same rows and reuses what it built before.
    ///
    /// - Parameters:
    ///   - steers: messages sent into a running turn that the phone shows before their entries. One without its entry
    ///     yet is a bubble after the live rows. Its entry, found by operation ID, takes its place: under the same row
    ///     ID with the "Steer" badge when the server marked it steered.
    ///   - expanded: the IDs of the rows the person opened in place.
    ///   - streamed: the agent's messages the app watched stream. Each one's words keep the row they streamed in.
    static func rows(
        entries: [Entry], live: LiveState, session: Session?, steers: [TranscriptSteer] = [],
        expanded: Set<String> = [], streamed: [EntryID: Date] = [:]
    ) -> [TranscriptRow] {
        TranscriptRows().rows(
            entries: entries, live: live, session: session, steers: steers, expanded: expanded, streamed: streamed)
    }

    /// Steers the model reads together sit together, as messages sent one after another do in a messenger: each
    /// bubble but the last leaves its badge to the next, when the two are in a row and their badges would say the
    /// same.
    static func club(_ rows: inout [TranscriptRow]) {
        for index in rows.indices.dropLast() {
            guard let steer = rows[index].steer, rows[index + 1].steer == steer else { continue }
            rows[index].joinsNextSteer = true
        }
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
    static func split(_ entries: [Entry]) -> [Segment] {
        var segments: [Segment] = []
        var start = 0
        func close(at end: Int) {
            if start < end { segments.append(.turn(start..<end)) }
            start = end
        }
        for (index, entry) in entries.enumerated() {
            if case .native(let native) = entry.body, native.nativeKind == "pi.compaction" {
                close(at: index)
                segments.append(.summarised(index))
                start = index + 1
            } else if entry.startsTurn {
                close(at: index)
            }
        }
        close(at: entries.count)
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

nonisolated extension TranscriptRow {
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

nonisolated extension RunState {
    var isCancelled: Bool {
        if case .cancelled = self { true } else { false }
    }
}

nonisolated fileprivate extension Entry {
    /// A message the person sent that isn't a question's answer or a steer into the turn going.
    var startsTurn: Bool {
        guard case .message(let message) = body, message.role.known == .user else { return false }
        return message.sent?.steered != true && !isServerWritten
    }
}
