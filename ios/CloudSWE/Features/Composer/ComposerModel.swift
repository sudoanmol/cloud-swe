import Foundation
import Observation

/// Where the composer's messages go.
enum ComposerTarget {
    /// An existing chat: messages, stops and take-backs go through the outbox; `service` fetches the images of a
    /// message taken back.
    case chat(outbox: Outbox, service: any CloudService)
    /// The new-chat screen: it creates the session and sends the submission itself. The draft stays in the box until
    /// that returns; a throw leaves it there.
    case newChat(submit: (ComposerSubmission) async throws -> Void)
}

/// The composer's state and actions. The draft lives in `ComposerDrafts` under the chat's key, so it outlives this
/// model; the chat's own state comes in as a `ComposerContext` with each call.
@Observable
final class ComposerModel {
    /// Per-run cancel lifecycle: in flight, accepted stop on the active run, or accepted withdrawal of a waiting input.
    enum CancelState: Equatable {
        case requesting(OperationID)
        case stopped
        case withdrawn
    }

    /// Dictation lifecycle: idle, actively listening, or finishing up (blocking re-entry on ✓).
    enum VoicePhase: Equatable {
        case idle
        case active(ComposerListening)
        case ending(ComposerListening)
    }

    struct VoiceRuntime {
        let id: UUID
        let transcriber: any Transcribing
        let task: Task<Void, Never>
    }

    private(set) var cancelStates: [RunID: CancelState] = [:]

    var cancels: [RunID: OperationID] {
        cancelStates.compactMapValues { state in
            if case .requesting(let id) = state { id } else { nil }
        }
    }
    /// A plain line shown above the composer after something didn't work.
    var notice: String?
    private(set) var voice: VoicePhase = .idle
    /// The voice wave's levels for the dictation under way: a new track each time listening starts.
    @ObservationIgnored var wave = DSVoiceWaveTrack(barDuration: VoiceMeter.slot)
    /// True while the new-chat screen's `submit` runs. The draft is in the box and can't be changed.
    private(set) var isSubmitting = false
    /// The messages this chat steered into a running turn, which the transcript shows as bubbles.
    var steerLog = SteerLog()

    @ObservationIgnored let key: ComposerDrafts.Key
    @ObservationIgnored let drafts: ComposerDrafts
    @ObservationIgnored let target: ComposerTarget
    @ObservationIgnored let now: () -> Date
    @ObservationIgnored let makeTranscriber: () -> any Transcribing
    /// Told when an edit's rewind is accepted, so the conversation can move to the new conversation's stream
    /// (`ConversationStore.rewound(_:before:)`).
    @ObservationIgnored var onRewound: ((RewindReceipt, EntryID) -> Void)?
    /// Told when the server refused a request because the chat moved to another conversation
    /// (`conversation_not_active`: it was rewound on another device), so the chat can move there
    /// (`ConversationStore.reconnect()`, whose next `session` event carries the new conversation).
    @ObservationIgnored var onConversationMoved: (() -> Void)?
    @ObservationIgnored var voiceRuntime: VoiceRuntime?

    var listening: ComposerListening? {
        switch voice {
        case .idle: nil
        case .active(let state), .ending(let state): state
        }
    }

    var isConfirmingEdit: Bool {
        get { drafts.slot(key).edit?.isConfirming ?? false }
        set {
            guard drafts.slot(key).edit != nil else { return }
            drafts.slot(key).edit?.isConfirming = newValue
        }
    }

    func setVoice(_ phase: VoicePhase) {
        voice = phase
    }

    init(
        key: ComposerDrafts.Key,
        drafts: ComposerDrafts,
        target: ComposerTarget,
        now: @escaping () -> Date = Date.init,
        makeTranscriber: @escaping () -> any Transcribing = { OnDeviceTranscriber() }
    ) {
        self.key = key
        self.drafts = drafts
        self.target = target
        self.now = now
        self.makeTranscriber = makeTranscriber
    }

    // MARK: Draft

    var saved: ComposerSaved {
        get { drafts[key] }
        set { drafts[key] = newValue }
    }

    var draft: ComposerDraft {
        get { drafts.slot(key).draft }
        set { drafts.slot(key).draft = newValue }
    }

    var text: String {
        get { draft.text }
        set { draft.text = newValue }
    }

    var images: [ComposerImage] { draft.images }
    var kept: ComposerDraft? { drafts.slot(key).kept }
    var edit: ComposerEdit? { drafts.slot(key).edit }

    // MARK: The send-or-stop button

    /// Text is required; images must be ready; voice must be done.
    var canSend: Bool {
        !draft.trimmedText.isEmpty && draft.text.utf16.count <= MessageLimits.text
            && draft.images.allSatisfy { $0.upload != nil } && draft.images.count <= AttachmentLimits.perMessage
            && listening == nil
    }

    /// Why Send is off for a draft over a limit. Typing can pass the text limit, and a returned or withdrawn message
    /// joined to a draft can pass the image limit. Nothing is dropped, so the person trims it first.
    var overLimit: String? {
        let extra = draft.images.count - AttachmentLimits.perMessage
        if extra > 0 {
            return "A message takes up to \(AttachmentLimits.perMessage) images. Remove \(extra) to send it."
        }
        if draft.text.utf16.count > MessageLimits.text { return "This message is too long to send. Shorten it first." }
        return nil
    }

    /// Stop while the agent runs and the box is empty; otherwise Send, enabled once there is something to send. A
    /// spinner while a new chat takes its first message.
    func trailingAction(in context: ComposerContext) -> DSComposerTrailingAction {
        if isSubmitting { return .sending }
        if context.activeRun != nil, draft.isEmpty, edit == nil { return .stop }
        return canSend && !isGoingBack(in: context) ? .sendEnabled : .sendDisabled
    }

    /// An edit's rewind is on its way. The chat is still on the conversation being cut, so a message sent now would
    /// go there and be refused: Send waits until the rewind is answered, usually within a second.
    private func isGoingBack(in context: ComposerContext) -> Bool {
        guard case .chat(let outbox, _) = target, let conversation = context.conversation else { return false }
        return outbox.pending(for: conversation.session).contains { item in
            if case .rewind(let from, _, _, _, nil) = item.kind { from == conversation } else { false }
        }
    }

    /// True when the chat's "…" menu should offer Stop first: the agent runs and the button is Send.
    func offersStopInMenu(in context: ComposerContext) -> Bool {
        context.activeRun != nil && trailingAction(in: context) != .stop
    }

    func placeholder(in context: ComposerContext) -> String {
        context.activeRun == nil ? "Reply…" : "Steer the agent…"
    }

    func tapTrailing(in context: ComposerContext) {
        if trailingAction(in: context) == .stop { stop(in: context) } else { send(in: context) }
    }

    // MARK: Send

    /// True when a plain send would steer, so the person may pick another way for this one message: Send is on, no
    /// edit is under way, and the chat is busy or has an earlier message of its own still in the outbox. The button's
    /// hold menu shows only then; an idle chat just sends.
    func offersSendChoice(in context: ComposerContext) -> Bool {
        guard trailingAction(in: context) == .sendEnabled, edit == nil, case .chat(let outbox, _) = target else {
            return false
        }
        return wouldSteer(in: context, outbox: outbox)
    }

    /// True when a message sent now joins a chat that is busy or soon will be, so it can't be sent as `reject`. The
    /// outbox counts: an earlier message of this chat may start a run first, and a steer to an idle chat starts
    /// normally.
    private func wouldSteer(in context: ComposerContext, outbox: Outbox) -> Bool {
        let earlier = context.conversation.map { !outbox.pendingMessages(in: $0).isEmpty } ?? false
        return context.isBusy || earlier
    }

    /// Sends the draft. While the chat is busy it steers, and the steer shows in the transcript at once
    /// (`steers(in:)`); with `queueing` it waits for the end of the turn instead (`followUp`). `queueing` changes
    /// nothing for an idle chat. It steers too while an earlier message of this chat is still in the outbox: that one
    /// may start a run first, and a steer to an idle chat starts normally. While editing, it asks first.
    func send(in context: ComposerContext, queueing: Bool = false) {
        guard canSend, !isSubmitting, !isGoingBack(in: context) else { return }
        if edit != nil {
            isConfirmingEdit = true
            return
        }
        switch target {
        case .newChat(let submit):
            submitKeepingDraft(through: submit)
        case .chat(let outbox, _):
            let (submission, sent) = takeSubmission()
            let mode: MessageMode =
                if wouldSteer(in: context, outbox: outbox) { queueing ? .followUp : .steer } else { .reject }
            if mode == .steer, let conversation = context.conversation {
                steerLog.record(submission, to: conversation)
            }
            Task { await deliver(submission, mode: mode, sent: sent, through: outbox, in: context) }
        }
    }

    /// Empties the composer into a submission.
    private func takeSubmission() -> (ComposerSubmission, ComposerDraft) {
        let sent = draft
        draft = ComposerDraft()
        notice = nil
        return (Self.submission(of: sent), sent)
    }

    /// The draft as a message with a new operation ID. That ID goes with the message for good.
    private static func submission(of draft: ComposerDraft) -> ComposerSubmission {
        ComposerSubmission(operationId: .random(), text: draft.trimmedText, images: draft.images.compactMap(\.upload))
    }

    private func deliver(
        _ submission: ComposerSubmission, mode: MessageMode, sent: ComposerDraft, through outbox: Outbox,
        in context: ComposerContext
    ) async {
        do {
            guard let conversation = context.conversation else {
                putBack(sent, because: nil)
                return
            }
            try await outbox.send(submission.request(mode: mode), images: submission.images, to: conversation)
            steerLog.accept(submission.operationId)
        } catch {
            // A refused steer's bubble leaves the chat as its text comes back to the composer.
            if putBack(sent, because: error) { steerLog.forget([submission.operationId]) }
        }
    }

    /// A new chat's first message stays in the box until the chat has taken it, and stays on a refusal, with the
    /// reason. After a sign-out the outbox holds the message and sends it after sign-in, so the box empties.
    private func submitKeepingDraft(through submit: @escaping (ComposerSubmission) async throws -> Void) {
        let submission = Self.submission(of: draft)
        notice = nil
        isSubmitting = true
        Task {
            defer { isSubmitting = false }
            do {
                try await submit(submission)
                draft = ComposerDraft()
            } catch is CancellationError {
            } catch ServiceError.signedOut {
                draft = ComposerDraft()
            } catch {
                notice = Self.message(for: error)
            }
        }
    }

    /// A message the server refused comes back to the composer. While an edit is open it lands in `kept` so the
    /// active edit buffer is never overwritten or destroyed on cancel. Returns true when it came back.
    @discardableResult
    func putBack(_ sent: ComposerDraft, because error: (any Error)?) -> Bool {
        if error is CancellationError || (error as? ServiceError) == .signedOut { return false }
        noteMoved(error)
        if saved.edit != nil {
            if var kept = saved.kept {
                kept.text = [sent.text, kept.text].joined(separator: "\n\n")
                kept.images = sent.images + kept.images
                saved.kept = kept
            } else {
                saved.kept = sent
            }
        } else if draft.isEmpty {
            draft = sent
        } else if saved.kept == nil {
            saved.kept = sent
        } else {
            // Both places are full: join the message into the draft, images too. Over the per-message limit, Send
            // waits until the person removes some (`overLimit` says so), rather than losing them.
            draft.text = [sent.text, draft.text].joined(separator: "\n\n")
            draft.images = sent.images + draft.images
        }
        notice = Self.message(for: error)
        return true
    }

    /// The chat moved to another conversation: tell the chat, so it follows.
    private func noteMoved(_ error: (any Error)?) {
        if (error as? ServiceError)?.code == .conversationNotActive { onConversationMoved?() }
    }

    static func message(for error: (any Error)?) -> String {
        switch error {
        case let error as ServiceError:
            switch error.code {
            // The server's text offers a follow-up: a message sent while the agent works steers it (or queues, from the
            // send button's menu), so sending again does just that.
            case .sessionBusy: "The agent started working meanwhile. Send it again to steer the agent."
            // The server's text says to reload; the chat follows the new conversation by itself.
            case .conversationNotActive:
                "This chat was rewound on another device, so it moved to where that left off. Send it again there."
            default:
                if case .api(_, let message, _) = error { message } else { "Couldn't reach the server. Try again." }
            }
        case let error as TranscriptionError: error.message
        case is ComposerImageError: "That image couldn't be read. Try another one."
        default: "Something went wrong. Try again."
        }
    }

    // MARK: Stop and take back

    /// Stops the run. Its waiting messages come back to the composer; a draft there is kept in the pill.
    func stop(in context: ComposerContext) {
        guard let run = context.activeRun, !context.isStopping, cancelStates[run] == nil else { return }
        cancel(run, then: .restore, in: context)
    }

    /// Takes a waiting message back into the composer. If the model took it first, nothing comes back and its pill
    /// becomes a sent message.
    func takeBack(_ input: PendingInput, in context: ComposerContext) {
        cancel(input.runId, then: .restore, in: context)
    }

    /// The pill's ✕: withdraws the waiting message and drops its text.
    func discard(_ input: PendingInput, in context: ComposerContext) {
        cancel(input.runId, then: .drop, in: context)
    }

    /// The pill's arrow: a queued message goes to the agent now, as a steer. The server can't move a waiting message,
    /// so it is withdrawn and sent again under a new operation ID, without passing through the composer. The steer's
    /// request is made now and saved with the cancel as one outbox item, so a kill in between still sends it. If its
    /// turn started first, nothing is sent and it runs as it was; a steer the server refuses comes back to the
    /// composer.
    func steerNow(_ input: PendingInput, in context: ComposerContext) {
        guard case .chat(let outbox, _) = target, let conversation = context.conversation,
            !isCancelling(input.runId)
        else { return }
        let operation = OperationID.random()
        // Its images are the session's already, so the steer names them by ID.
        let steer = SubmitMessageRequest(
            operationId: .random(), mode: .steer, text: input.text,
            attachments: input.attachments.isEmpty ? nil : input.attachments)
        cancelStates[input.runId] = .requesting(operation)
        steerLog.record(steer, to: conversation)
        Task {
            defer { clearRequesting(input.runId, operation: operation) }
            var withdrew = false
            do {
                let sent = try await outbox.steerNow(
                    cancelling: CancelRunRequest(operationId: operation, runId: input.runId), queued: input.operationId,
                    in: conversation, thenSend: steer
                ) { response in
                    withdrew = response.restoredMessages.contains { $0.operationId == input.operationId }
                    noteCancelled(response, run: input.runId, in: context)
                }
                if sent == nil { steerLog.forget([steer.operationId]) } else { steerLog.accept(steer.operationId) }
            } catch is CancellationError {
            } catch ServiceError.signedOut {
                // The outbox keeps the cancel and its steer, and sends both after sign-in.
            } catch {
                steerLog.forget([steer.operationId])
                // The model took it first, or the run already ended: it runs as it was.
                if !withdrew, (error as? ServiceError)?.code == .runNotActive { return }
                noteMoved(error)
                if withdrew {
                    restore(
                        [RestoredMessage(
                            operationId: input.operationId, mode: input.mode, text: input.text,
                            attachments: input.attachments)],
                        in: conversation.session)
                }
                notice = Self.message(for: error)
            }
        }
    }

    /// Messages sent from this chat that the server hasn't taken yet: their images uploading, or no answer so far. An
    /// edit's rewind shows as going back until it is answered; then its message shows like any other, here or in
    /// the conversation the rewind made. A steer isn't listed: its bubble in the transcript says where it is.
    func sending(in context: ComposerContext) -> [ComposerSending] {
        guard case .chat(let outbox, _) = target, let conversation = context.conversation else { return [] }
        return outbox.pending(for: conversation.session).compactMap { item in
            let request: SubmitMessageRequest
            switch item.kind {
            case .submitMessage(let to, let message, _) where to == conversation && message.mode != .steer:
                request = message
            case .startChat(_, let message, _, let created) where created == conversation: request = message
            case .rewind(let from, _, let message, _, nil) where from == conversation:
                let status: ComposerSending.Status = if case .retrying = item.status { .noAnswer } else { .goingBack }
                return ComposerSending(id: item.id, text: message.text, status: status)
            case .rewind(let from, _, let message, _, let rewound?) where from == conversation || rewound == conversation:
                request = message
            default: return nil
            }
            let status = sendingStatus(of: item, images: request.attachments?.count ?? 0)
            return ComposerSending(id: item.id, text: request.text, status: status)
        }
    }

    /// Where a message in the outbox is: no answer yet, its images uploading, or on its way.
    func sendingStatus(of item: OutboxItem, images: Int) -> ComposerSending.Status {
        if case .retrying = item.status { return .noAnswer }
        guard case .chat(let outbox, _) = target else { return .sending }
        let uploaded = outbox.uploadedImages[item.id] ?? 0
        return uploaded < images ? .uploading(done: uploaded, of: images) : .sending
    }

    /// The waiting messages to show as pills: those not yet picked up and not being taken back or steered now. A
    /// steer isn't one: it shows in the transcript, as a bubble waiting to be read. A mode this build doesn't know
    /// stays a pill.
    func waiting(in context: ComposerContext) -> [PendingInput] {
        var steering: Set<OperationID> = []
        if case .chat(let outbox, _) = target {
            for item in outbox.pending { if case .steerNow(_, _, let queued, _, _) = item.kind { steering.insert(queued) } }
        }
        return context.waiting.filter {
            $0.mode.known != .steer && cancelStates[$0.runId] == nil && !steering.contains($0.operationId)
        }
    }

    func isCancelling(_ run: RunID) -> Bool {
        if case .requesting = cancelStates[run] { true } else { false }
    }

    private func clearRequesting(_ run: RunID, operation: OperationID) {
        if cancelStates[run] == .requesting(operation) { cancelStates[run] = nil }
    }

    /// What becomes of the messages a cancel gives back.
    private enum Withdrawn {
        case restore, drop
    }

    private func cancel(_ run: RunID, then fate: Withdrawn, in context: ComposerContext) {
        guard case .chat(let outbox, _) = target, let conversation = context.conversation, !isCancelling(run) else {
            return
        }
        let operation = OperationID.random()
        cancelStates[run] = .requesting(operation)
        Task {
            defer { clearRequesting(run, operation: operation) }
            do {
                let response = try await outbox.cancelRun(CancelRunRequest(operationId: operation, runId: run), in: conversation)
                noteCancelled(response, run: run, in: context)
                if fate == .restore { restore(response.restoredMessages, in: conversation.session) }
            } catch let error as ServiceError where error.code == .runNotActive {
                // The model took it first, or the run already ended: nothing to bring back.
            } catch is CancellationError {
            } catch {
                noteMoved(error)
                notice = Self.message(for: error)
            }
        }
    }

    /// A cancel was answered: a stopped run's button stays put until the session says so, its withdrawn messages'
    /// pills stay hidden until the session stops listing them, and steers it gave back leave the transcript.
    private func noteCancelled(_ response: CancelRunResponse, run: RunID, in context: ComposerContext) {
        var live = Set(context.pending.map(\.runId))
        if let active = context.activeRun { live.insert(active) }
        cancelStates = cancelStates.filter { key, state in
            if case .requesting = state { return true }
            return live.contains(key)
        }
        cancelStates[run] = run == context.activeRun ? .stopped : .withdrawn
        steerLog.forget(response.restoredMessages.map(\.operationId))
    }

    /// Puts withdrawn messages in the composer. While an edit is open they land in `kept` so the edit buffer is never
    /// overwritten or discarded on cancel.
    func restore(_ messages: [RestoredMessage], in session: SessionID) {
        guard !messages.isEmpty else { return }
        let text = messages.map(\.text).joined(separator: "\n\n")
        let ids = messages.flatMap(\.attachments)
        if saved.edit != nil {
            if var kept = saved.kept {
                kept.text = [kept.text, text].joined(separator: "\n\n")
                saved.kept = kept
            } else {
                saved.kept = ComposerDraft(text: text)
            }
        } else if draft.isEmpty {
            draft = ComposerDraft(text: text)
        } else if saved.kept == nil {
            saved.kept = draft
            draft = ComposerDraft(text: text)
        } else {
            draft.text = [draft.text, text].joined(separator: "\n\n")
        }
        fetch(ids, in: session)
    }

    /// The kept draft's pill was tapped: it comes back, and anything in the composer takes its place in the pill.
    func restoreKept() {
        guard let kept = saved.kept else { return }
        saved.kept = draft.isEmpty ? nil : draft
        draft = kept
    }

    func discardKept() {
        saved.kept = nil
    }

    // MARK: Edit an earlier message

    /// Starts editing a message: its text (and images) fill the composer, and the draft there is put aside.
    func beginEditing(entry: EntryID, text: String, images: [AttachmentID] = [], laterMessages: Int, in session: SessionID) {
        let stashed = saved.edit?.stashed ?? draft
        saved.edit = ComposerEdit(entry: entry, laterMessages: laterMessages, stashed: stashed)
        draft = ComposerDraft(text: text)
        fetch(Array(images.prefix(AttachmentLimits.perMessage)), in: session)
    }

    func cancelEditing() {
        guard let edit = saved.edit else { return }
        saved.edit = nil
        draft = edit.stashed
    }

    var editConfirmation: String {
        let count = edit?.laterMessages ?? 0
        let messages = count == 1 ? "The message after this one is" : "The \(count) messages after this one are"
        return "\(messages) removed from the chat for good. Files the agent changed stay as they are."
    }

    /// "Remove and send": rewinds to just before the message, then sends the new text to the new conversation. The
    /// outbox holds both as one item, so a kill in between still sends the message after the rewind. The chat moves
    /// to the new conversation as soon as the rewind is answered.
    func confirmEdit(in context: ComposerContext) {
        isConfirmingEdit = false
        guard let edit = saved.edit, canSend, case .chat(let outbox, _) = target, let conversation = context.conversation
        else { return }
        let rewindID = edit.rewindOperation ?? .random()
        let (submission, sent) = takeSubmission()
        saved.edit = nil
        draft = edit.stashed
        Task {
            var rewound = false
            do {
                try await outbox.rewind(
                    RewindRequest(operationId: rewindID, before: edit.entry), in: conversation,
                    thenSend: submission.request(mode: .reject), images: submission.images
                ) { receipt in
                    rewound = true
                    onRewound?(receipt, edit.entry)
                }
            } catch is CancellationError {
            } catch ServiceError.signedOut {
                // The outbox keeps the rewind and its message, and sends both after sign-in.
            } catch {
                guard !rewound else {
                    putBack(sent, because: error)
                    return
                }
                // The rewind was refused, so nothing was cut: the edit comes back as it was.
                noteMoved(error)
                saved.edit = ComposerEdit(
                    entry: edit.entry, laterMessages: edit.laterMessages, stashed: draft, rewindOperation: rewindID)
                draft = sent
                notice = Self.message(for: error)
            }
        }
    }
}
