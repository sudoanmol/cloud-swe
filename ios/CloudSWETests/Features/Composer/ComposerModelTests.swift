import Foundation
import ImageIO
import Testing
import UIKit
import UniformTypeIdentifiers

@testable import CloudSWE

/// A composer on a sample chat, with a real outbox over `SampleService` that never waits between retries.
private final class ComposerRig {
    let service: SampleService
    let outbox: Outbox
    let model: ComposerModel
    let session: SessionID
    private let folder = TemporaryFolder()

    init(
        _ session: Session = SampleState.retryChat, drafts: ComposerDrafts = ComposerDrafts(),
        transcriber: ScriptedTranscriber = ScriptedTranscriber([], final: ""),
        sleep: @escaping Outbox.Sleep = { _ in }
    ) {
        service = SampleService(.chats)
        service.update { $0.store(session) }
        outbox = Outbox(service: service, directory: folder.url, sleep: sleep)
        self.session = session.id
        model = ComposerModel(
            key: .session(session.id), drafts: drafts, target: .chat(outbox: outbox, service: service),
            makeTranscriber: { transcriber })
    }

    func context() async throws -> ComposerContext {
        ComposerContext(session: try await service.session(session))
    }

    var sent: [SubmitMessageRequest] {
        service.calls(to: .submitMessage).compactMap {
            if case .submitMessage(let request, _) = $0 { request } else { nil }
        }
    }

    var cancels: [CancelRunRequest] {
        service.calls(to: .cancelRun).compactMap {
            if case .cancelRun(let request, _) = $0 { request } else { nil }
        }
    }
}

extension ComposerImageMaker {
    fileprivate static func pixelSize(of data: Data) -> CGSize? {
        UIImage(data: data)?.cgImage.map { CGSize(width: $0.width, height: $0.height) }
    }
}

private let waitingMessage = Sample.pendingInput("Cap the wait at 60 seconds.", run: "run-steer")

private var retryingWithWaiting: Session {
    SampleState.retryChat.changing { $0.pending = [waitingMessage] }
}

/// A message queued to run after the turn (`followUp`): the only kind the strip over the composer lists.
private let queuedMessage = Sample.pendingInput("After this, run the tests.", mode: .followUp, run: "run-queued")

private var retryingWithQueued: Session {
    SampleState.retryChat.changing { $0.pending = [queuedMessage] }
}

nonisolated private func pngData(width: Int, height: Int) -> Data {
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { context in
        for row in stride(from: 0, to: height, by: 8) {
            UIColor(hue: CGFloat(row) / CGFloat(height), saturation: 0.8, brightness: 0.9, alpha: 1).setFill()
            context.fill(CGRect(x: 0, y: row, width: width, height: 8))
        }
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerButtonTests {
    @Test func idleShowsSendThatNeedsTextAndEnforcesUTF16TextLimit() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        let context = try await rig.context()
        #expect(context.activeRun == nil)
        #expect(rig.model.trailingAction(in: context) == .sendDisabled)
        rig.model.text = "  \n"
        #expect(rig.model.trailingAction(in: context) == .sendDisabled)
        rig.model.text = "Add a test."
        #expect(rig.model.trailingAction(in: context) == .sendEnabled)

        // Limit is measured in UTF-16 code units (emoji = 2 units each).
        let exactLimit = String(repeating: "a", count: MessageLimits.text)
        rig.model.text = exactLimit
        #expect(rig.model.overLimit == nil)
        #expect(rig.model.canSend)

        rig.model.text = String(repeating: "a", count: MessageLimits.text - 1) + "🚀"
        #expect(rig.model.overLimit != nil)
        #expect(!rig.model.canSend)
        #expect(rig.model.trailingAction(in: context) == .sendDisabled)
        #expect(rig.model.overLimit == "This message is too long to send. Shorten it first.")
    }

    @Test func runningShowsStopUntilSomethingIsTyped() async throws {
        let rig = ComposerRig()
        let context = try await rig.context()
        #expect(context.activeRun == "run-retry")
        #expect(rig.model.trailingAction(in: context) == .stop)
        #expect(!rig.model.offersStopInMenu(in: context))
        rig.model.text = "Also retry on 502."
        #expect(rig.model.trailingAction(in: context) == .sendEnabled)
        #expect(rig.model.offersStopInMenu(in: context))
    }

    @Test func aRetryingOrCancellingRunStillCountsAsRunning() {
        let retrying = SampleState.retryChat.changing {
            $0.run = .retrying(.init(runId: "run-r", code: Open(.overloaded), message: "busy", nextAttemptAt: Sample.now))
        }
        #expect(ComposerContext(session: retrying).activeRun == "run-r")
        let cancelling = ComposerContext(session: SampleState.retryChat.changing { $0.run = .cancelling("run-c") })
        #expect(cancelling.activeRun == "run-c")
        #expect(cancelling.isStopping)
        #expect(ComposerContext(session: SampleState.retryChat.changing { $0.run = .completed("x") }).activeRun == nil)
    }

    @Test func aWaitingChatCanBeStoppedAndTakesAMessage() {
        let context = ComposerContext(
            session: SampleState.retryChat.changing { $0.run = .waiting(.init(runId: "run-w", for: Open(.subagents))) })
        #expect(context.activeRun == "run-w")
        #expect(context.isWaiting)
        #expect(ComposerRig().model.trailingAction(in: context) == .stop)
    }

    @Test func stoppingKeepsTheDraftAndCancelsTheRun() async throws {
        let rig = ComposerRig()
        let context = try await rig.context()
        rig.model.stop(in: context)
        try await waitUntil { rig.cancels.count == 1 }
        #expect(rig.cancels.first?.runId == "run-retry")
        try await waitUntil { rig.model.cancels.isEmpty }
        #expect(try await rig.service.session(rig.session).run == .cancelled("run-retry"))

        // Stop again before the screen hears the run ended: no second cancel.
        rig.model.stop(in: context)
        await rig.outbox.waitUntilIdle()
        #expect(rig.cancels.count == 1)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerSendTests {
    @Test func aMessageDuringARunSteers() async throws {
        let rig = ComposerRig()
        rig.model.text = "  Also retry on 502.  "
        rig.model.send(in: try await rig.context())
        #expect(rig.model.text.isEmpty)
        try await waitUntil { rig.sent.count == 1 }
        #expect(rig.sent.first?.mode == .steer)
        #expect(rig.sent.first?.text == "Also retry on 502.")
        #expect(rig.sent.first?.attachments == nil)
    }

    @Test func aQueuedMessageDuringARunIsAFollowUp() async throws {
        let rig = ComposerRig()
        rig.model.text = "After this, run the tests."
        rig.model.send(in: try await rig.context(), queueing: true)
        #expect(rig.model.text.isEmpty)
        try await waitUntil { rig.sent.count == 1 }
        #expect(rig.sent.first?.mode == .followUp)
        #expect(rig.sent.first?.text == "After this, run the tests.")
    }

    @Test func idleSendsNormallyEvenWhenQueueingIsRequested() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.model.text = "First idle send."
        rig.model.send(in: try await rig.context())
        try await waitUntil { rig.sent.count == 1 }
        #expect(rig.sent.last?.mode == .reject)

        let rig2 = ComposerRig(SampleState.darkModeChat)
        rig2.model.text = "Idle send with queueing."
        rig2.model.send(in: try await rig2.context(), queueing: true)
        try await waitUntil { rig2.sent.count == 1 }
        #expect(rig2.sent.last?.mode == .reject)
    }

    @Test func theSendChoiceIsOfferedOnlyWhereATapWouldSteer() async throws {
        let running = ComposerRig()
        let runningContext = try await running.context()
        #expect(!running.model.offersSendChoice(in: runningContext))  // nothing to send
        running.model.text = "Also retry on 502."
        #expect(running.model.offersSendChoice(in: runningContext))

        let idle = ComposerRig(SampleState.darkModeChat)
        idle.model.text = "Add a test."
        #expect(!idle.model.offersSendChoice(in: try await idle.context()))

        let waiting = ComposerRig(SampleState.darkModeChat.changing { $0.pending = [waitingMessage] })
        waiting.model.text = "One more thing."
        #expect(waiting.model.offersSendChoice(in: try await waiting.context()))

        let newChat = ComposerModel(
            key: .newChat, drafts: ComposerDrafts(), target: .newChat(submit: { _ in }))
        newChat.text = "Start here."
        #expect(!newChat.offersSendChoice(in: .newChat))
    }

    @Test func aMessageWithNoAnswerRetriesUnderTheSameOperationIDForBothNormalAndQueuedModes() async throws {
        let idleRig = ComposerRig(SampleState.darkModeChat)
        idleRig.service.onNext(.submitMessage, .fail(.noAnswer))
        idleRig.model.text = "Add a test."
        idleRig.model.send(in: try await idleRig.context())
        try await waitUntil { idleRig.sent.count == 2 }
        #expect(idleRig.sent[0].operationId == idleRig.sent[1].operationId)
        await idleRig.outbox.waitUntilIdle()
        #expect(idleRig.model.text.isEmpty)
        #expect(idleRig.model.notice == nil)

        let queuedRig = ComposerRig()
        queuedRig.service.onNext(.submitMessage, .fail(.noAnswer))
        queuedRig.model.text = "After this, run the tests."
        queuedRig.model.send(in: try await queuedRig.context(), queueing: true)
        try await waitUntil { queuedRig.sent.count == 2 }
        #expect(queuedRig.sent.map(\.mode) == [.followUp, .followUp])
        #expect(queuedRig.sent[0].operationId == queuedRig.sent[1].operationId)
        await queuedRig.outbox.waitUntilIdle()
        #expect(queuedRig.model.text.isEmpty)
    }

    @Test func aRefusedMessageComesBackWithANotice() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
        rig.model.text = "Add a test."
        rig.model.send(in: try await rig.context())
        try await waitUntil { rig.model.notice != nil }
        #expect(rig.model.text == "Add a test.")
    }

    @Test func aChatRewoundElsewhereMovesAndKeepsTheMessage() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        var moved = 0
        rig.model.onConversationMoved = { moved += 1 }
        rig.service.onNext(.submitMessage, .fail(.refusal(.conversationNotActive)))
        rig.model.text = "Add a test."
        rig.model.send(in: try await rig.context())
        try await waitUntil { rig.model.notice != nil }
        #expect(moved == 1)
        #expect(rig.model.text == "Add a test.")
    }

    @Test func messagesWaitingForTheModelMakeTheNextOneSteer() async throws {
        let rig = ComposerRig(SampleState.darkModeChat.changing { $0.pending = [waitingMessage] })
        let context = try await rig.context()
        #expect(context.activeRun == nil)
        #expect(context.isBusy)
        rig.model.text = "One more thing."
        rig.model.send(in: context)
        try await waitUntil { rig.sent.count == 1 }
        #expect(rig.sent.first?.mode == .steer)
    }

    @Test func aChatCheckingWhatACommandDidIsBusy() {
        let settling = SampleState.darkModeChat.changing {
            $0.run = .uncertain(.init(runId: "run-u", operationId: .random(), reason: "The sandbox stopped answering."))
        }
        let context = ComposerContext(session: settling)
        #expect(context.activeRun == nil)
        #expect(context.isBusy)
    }

    @Test func aMessageOnItsWayShowsAboveTheComposerUntilTheServerTakesIt() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        let context = try await rig.context()
        let upload = rig.service.holdNext(.uploadAttachment)
        let image = OutboxImage(id: .random(), model: OutboxImageFile(data: pngData(width: 8, height: 8), mediaType: .png))
        rig.model.saved.draft = ComposerDraft(text: "Here is the 429 body", images: [
            ComposerImage(id: image.id, state: .ready(image))
        ])
        rig.model.send(in: context)
        await upload.arrived()
        let uploading = rig.model.sending(in: context)
        #expect(uploading.map(\.text) == ["Here is the 429 body"])
        #expect(uploading.first?.status == .uploading(done: 0, of: 1))

        let message = rig.service.holdNext(.submitMessage)
        upload.release()
        await message.arrived()
        #expect(rig.model.sending(in: context).first?.status == .sending)
        message.release()
        await rig.outbox.waitUntilIdle()
        #expect(rig.model.sending(in: context).isEmpty)
    }

    @Test func theDraftSurvivesLeavingTheChat() {
        let drafts = ComposerDrafts()
        let first = ComposerRig(drafts: drafts)
        first.model.text = "Half a thought"
        let again = ComposerRig(drafts: drafts)
        #expect(again.model.text == "Half a thought")
        let other = ComposerModel(key: .newChat, drafts: drafts, target: .newChat(submit: { _ in }))
        #expect(other.text.isEmpty)
    }

    @Test func quoteFormatsMultiLineTextAndSeparatesFromExistingDraft() {
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.model.quote("line 1\n\nline 3")
        #expect(rig.model.text == "> line 1\n> \n> line 3\n\n")

        // Appending after text without a trailing newline inserts a blank line; with a trailing newline inserts one.
        rig.model.text = "Existing"
        rig.model.quote("next")
        #expect(rig.model.text == "Existing\n\n> next\n\n")

        rig.model.text = "Existing\n"
        rig.model.quote("next")
        #expect(rig.model.text == "Existing\n\n> next\n\n")
    }

    @Test func aMessageOnItsWaySaysWhereItIs() {
        let states: [ComposerSending.Status] = [.uploading(done: 1, of: 3), .sending, .noAnswer, .goingBack]
        #expect(states.map { ComposerSending(id: "op-1", text: "Hi", status: $0).line } == [
            "Uploading images · 1 of 3", "Sending…", "No answer from the server. Trying again.", "Going back…",
        ])
    }

    @Test func aMessageTheAgentOvertookSaysHowToSteer() {
        #expect(
            ComposerModel.message(for: ServiceError.refusal(.sessionBusy))
                == "The agent started working meanwhile. Send it again to steer the agent.")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerTakeBackTests {
    @Test func takingBackWithoutADraftFillsTheComposerForSteersAndQueuedMessages() async throws {
        let rig = ComposerRig(retryingWithWaiting)
        let context = try await rig.context()
        #expect(rig.model.steers(in: context).map(\.state) == [.waiting])
        rig.model.takeBack(waitingMessage, in: context)
        #expect(rig.model.steers(in: context).isEmpty)
        try await waitUntil { rig.model.text == "Cap the wait at 60 seconds." }
        #expect(rig.cancels.map(\.runId) == ["run-steer"])
        #expect(rig.model.kept == nil)
        #expect(try await rig.service.session(rig.session).run == .running("run-retry"))

        let queuedRig = ComposerRig(retryingWithQueued)
        let queuedContext = try await queuedRig.context()
        #expect(queuedRig.model.waiting(in: queuedContext) == [queuedMessage])
        queuedRig.model.takeBack(queuedMessage, in: queuedContext)
        #expect(queuedRig.model.waiting(in: queuedContext).isEmpty)
        try await waitUntil { queuedRig.model.text == "After this, run the tests." }
        #expect(queuedRig.cancels.map(\.runId) == ["run-queued"])
    }

    @Test func steeringAQueuedMessageNowSendsItAgainAsASteer() async throws {
        let image: AttachmentID = "image-1"
        let queued = Sample.pendingInput(
            "After this, run the tests.", mode: .followUp, run: "run-queued", attachments: [image])
        let rig = ComposerRig(SampleState.retryChat.changing { $0.pending = [queued] })
        rig.service.update {
            $0.attachments[SampleAttachmentKey(id: image, original: false)] = AttachmentBytes(
                data: pngData(width: 40, height: 30), mediaType: "image/png")
        }
        rig.model.text = "Half a thought"
        let context = try await rig.context()
        rig.model.steerNow(queued, in: context)
        #expect(rig.model.waiting(in: context).isEmpty)
        try await waitUntil { rig.sent.count == 1 }
        #expect(rig.cancels.map(\.runId) == ["run-queued"])
        #expect(rig.sent.first?.mode == .steer)
        #expect(rig.sent.first?.text == "After this, run the tests.")
        #expect(rig.sent.first?.attachments == [image])
        #expect(rig.sent.first?.operationId != queued.operationId)
        // It shows in the chat as a steer, like one sent with Send.
        #expect(rig.model.steerLog.steers.map(\.text) == ["After this, run the tests."])
        // The draft being typed is left alone.
        #expect(rig.model.text == "Half a thought")
        #expect(rig.model.kept == nil)
        let pending = try await rig.service.session(rig.session).pending
        #expect(pending.map(\.mode) == [Open(.steer)])
    }

    @Test func steeringAQueuedMessageItsTurnAlreadyTookSendsNothing() async throws {
        let rig = ComposerRig(retryingWithQueued)
        let context = try await rig.context()
        // The model picks the message up before the arrow's cancel arrives.
        rig.service.update { $0.store(SampleState.retryChat) }
        rig.model.steerNow(queuedMessage, in: context)
        try await waitUntil { rig.cancels.count == 1 && rig.model.cancels.isEmpty }
        await rig.outbox.waitUntilIdle()
        #expect(rig.sent.isEmpty)
        #expect(rig.model.text.isEmpty)
        #expect(rig.model.notice == nil)
    }

    @Test func steerNowRefusalAfterWithdrawRestoresTheMessageAndClearsSteerLog() async throws {
        let rig = ComposerRig(retryingWithQueued)
        rig.service.onNext(.submitMessage, .fail(.refusal(.inputQueueFull)))
        let context = try await rig.context()
        rig.model.steerNow(queuedMessage, in: context)
        try await waitUntil { rig.model.notice != nil }
        #expect(rig.model.text == "After this, run the tests.")
        #expect(rig.model.steerLog.steers.isEmpty)
    }

    @Test func takingBackOverADraftKeepsItInThePill() async throws {
        let rig = ComposerRig(retryingWithWaiting)
        rig.model.text = "Here is the 429 body"
        rig.model.takeBack(waitingMessage, in: try await rig.context())
        try await waitUntil { rig.model.text == "Cap the wait at 60 seconds." }
        #expect(rig.model.kept?.text == "Here is the 429 body")
        #expect(rig.model.kept?.summary == "Here is the 429 body")

        rig.model.restoreKept()
        #expect(rig.model.text == "Here is the 429 body")
        #expect(rig.model.kept?.text == "Cap the wait at 60 seconds.")
        rig.model.discardKept()
        #expect(rig.model.kept == nil)
    }

    @Test func aMessageTheModelTookFirstBringsNothingBack() async throws {
        let rig = ComposerRig(retryingWithWaiting)
        let context = try await rig.context()
        rig.service.update { state in
            state.store(retryingWithWaiting.changing { $0.pending = [] })
        }
        rig.model.text = "Here is the 429 body"
        rig.model.takeBack(waitingMessage, in: context)
        try await waitUntil { rig.cancels.count == 1 && rig.model.cancels.isEmpty }
        #expect(rig.model.text == "Here is the 429 body")
        #expect(rig.model.kept == nil)
        #expect(rig.model.notice == nil)
    }

    @Test func aMessageReturnedToAFullComposerKeepsItsImages() {
        let rig = ComposerRig(SampleState.darkModeChat)
        let image = OutboxImage(id: .random(), model: OutboxImageFile(data: pngData(width: 8, height: 8), mediaType: .png))
        rig.model.saved.kept = ComposerDraft(text: "Kept for later")
        rig.model.text = "Half a thought"
        rig.model.putBack(
            ComposerDraft(text: "Here is the 429 body", images: [ComposerImage(id: image.id, state: .ready(image))]),
            because: ServiceError.badAnswer(status: 500))
        #expect(rig.model.text == "Here is the 429 body\n\nHalf a thought")
        #expect(rig.model.images.map(\.id) == [image.id])
        #expect(rig.model.kept?.text == "Kept for later")
        #expect(rig.model.overLimit == nil)
    }

    /// A steered queued message the server refused after a relaunch names its images by ID, with no files held: they
    /// are fetched back, and the draft being typed stays put.
    @Test func aRefusedSteerHandedBackFetchesItsImagesByID() async throws {
        let image: AttachmentID = "image-1"
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.service.update {
            $0.attachments[SampleAttachmentKey(id: image, original: false)] = AttachmentBytes(
                data: pngData(width: 40, height: 30), mediaType: "image/png")
        }
        rig.model.text = "Half a thought"
        rig.model.giveBack(
            OutboxReturned(
                session: rig.session,
                message: SubmitMessageRequest(
                    operationId: .random(), mode: .steer, text: "Then run the full suite.", attachments: [image]),
                images: [], error: ServiceError.badAnswer(status: 500)))
        #expect(rig.model.text == "Half a thought")
        #expect(rig.model.kept?.text == "Then run the full suite.")
        try await waitUntil { rig.model.kept?.images.first?.upload != nil }
        #expect(rig.model.kept?.images.map(\.id) == [image])
        #expect(rig.model.images.isEmpty)
    }

    @Test func withdrawnMessagesBringEveryImageBackAndSayWhySendWaits() {
        let rig = ComposerRig(SampleState.darkModeChat)
        let first = (1...3).map { AttachmentID("first-\($0)") }
        let second = (1...3).map { AttachmentID("second-\($0)") }
        rig.model.restore([
            RestoredMessage(operationId: .random(), mode: .init(.steer), text: "Use these.", attachments: first),
            RestoredMessage(operationId: .random(), mode: .init(.steer), text: "And these.", attachments: second),
        ], in: rig.session)
        #expect(rig.model.images.map(\.id) == first + second)
        #expect(rig.model.overLimit != nil)
        rig.model.removeImage(second[2])
        #expect(rig.model.overLimit == nil)
    }

    @Test func aTakenBackMessageBringsItsImagesBack() async throws {
        let image: AttachmentID = "image-1"
        let png = pngData(width: 40, height: 30)
        let waiting = Sample.pendingInput("Here is the 429 body", run: "run-steer", attachments: [image])
        let rig = ComposerRig(SampleState.retryChat.changing { $0.pending = [waiting] })
        rig.service.update {
            $0.attachments[SampleAttachmentKey(id: image, original: false)] = AttachmentBytes(data: png, mediaType: "image/png")
        }
        rig.model.takeBack(waiting, in: try await rig.context())
        try await waitUntil { rig.model.images.first?.upload != nil }
        #expect(rig.model.images.map(\.id) == [image])
        #expect(rig.model.images.first?.upload?.model == OutboxImageFile(data: png, mediaType: .png))
        #expect(rig.model.images.first?.thumbnail != nil)

        rig.model.send(in: try await rig.context())
        try await waitUntil { rig.sent.count == 1 }
        #expect(rig.sent.first?.attachments == [image])
    }

    @Test func anImageThatCannotBeFetchedBackSaysSo() async throws {
        let waiting = Sample.pendingInput("Here is the 429 body", run: "run-steer", attachments: ["image-gone"])
        let rig = ComposerRig(SampleState.retryChat.changing { $0.pending = [waiting] })
        rig.model.takeBack(waiting, in: try await rig.context())
        try await waitUntil { rig.model.notice != nil }
        #expect(rig.model.notice == "An image couldn't be brought back. Remove it, or add it again.")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerEditTests {
    @Test func editingAsksThenRewindsAndSends() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        var rewound: [EntryID] = []
        rig.model.onRewound = { _, entry in rewound.append(entry) }
        rig.model.text = "My draft"
        rig.model.beginEditing(entry: "3", text: "Add a dark mode.", laterMessages: 1, in: rig.session)
        #expect(rig.model.text == "Add a dark mode.")
        #expect(!rig.model.editConfirmation.isEmpty)
        let context = try await rig.context()
        rig.model.send(in: context)
        #expect(rig.model.isConfirmingEdit)
        #expect(rig.sent.isEmpty)

        rig.model.confirmEdit(in: context)
        #expect(rig.model.text == "My draft")
        try await waitUntil { rig.sent.count == 1 }
        // The edit's own task hears of the rewind a moment after the outbox sends the message.
        try await waitUntil { rewound == ["3"] }
        guard case .submitMessage(_, let conversation) = rig.service.calls(to: .submitMessage).first else {
            Issue.record("No message")
            return
        }
        #expect(conversation.conversation == "2")
        #expect(rig.sent.first?.text == "Add a dark mode.")
    }

    @Test func cancellingAnEditBringsTheDraftBack() {
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.model.text = "My draft"
        rig.model.beginEditing(entry: "1", text: "Old text", laterMessages: 3, in: rig.session)
        rig.model.cancelEditing()
        #expect(rig.model.text == "My draft")
        #expect(rig.model.edit == nil)
    }

    @Test func beginEditingInStoreCountsOnlyLaterMessagesAndExtractsImages() throws {
        let image: AttachmentID = "img-edit-1"
        let entries = [
            Sample.user("Original", id: "1", images: [image]),
            Sample.tool("read", arguments: [:], outcome: .succeeded(output: nil), id: "2"),
            Sample.assistant("Reply", id: "3"),
            Sample.user("Follow-up", id: "4"),
        ]
        let store = ConversationStore(snapshot: try ConversationSamples.snapshot(entries: entries))
        let rig = ComposerRig(SampleState.darkModeChat)

        rig.model.beginEditing("missing", text: "Nope", in: store)
        #expect(rig.model.edit == nil)

        rig.model.beginEditing("1", text: "Original", in: store)
        #expect(rig.model.edit?.entry == "1")
        #expect(rig.model.edit?.laterMessages == 2, "tool entries are excluded from laterMessages count")
        #expect(rig.model.images.map(\.id) == [image])
    }

    @Test func anEditShowsGoingBackUntilItsRewindIsAnswered() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        var rewound: [EntryID] = []
        rig.model.onRewound = { _, entry in rewound.append(entry) }
        rig.model.beginEditing(entry: "3", text: "Add a dark mode.", laterMessages: 1, in: rig.session)
        let context = try await rig.context()
        let rewind = rig.service.holdNext(.rewind)
        rig.model.confirmEdit(in: context)
        await rewind.arrived()
        #expect(rig.model.sending(in: context).map(\.text) == ["Add a dark mode."])
        #expect(rewound.isEmpty)
        // A message now would go to the conversation being cut, so Send waits for the rewind.
        let draft = rig.model.text
        rig.model.text = "Also check the tests."
        #expect(rig.model.trailingAction(in: context) == .sendDisabled)
        rig.model.send(in: context)
        #expect(rig.model.text == "Also check the tests.")
        rig.model.text = draft

        rewind.release()
        try await waitUntil { rig.sent.count == 1 }
        await rig.outbox.waitUntilIdle()
        // The outbox sends the message as soon as the rewind is answered, and the edit's own task hears of the rewind
        // a moment after: the message can be sent first.
        try await waitUntil { rewound == ["3"] }
        #expect(rig.model.sending(in: context).isEmpty)
    }

    @Test func aMessageRefusedAfterItsRewindComesBackToTheComposer() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.model.beginEditing(entry: "3", text: "Add a dark mode.", laterMessages: 1, in: rig.session)
        rig.service.onNext(
            .submitMessage, .fail(.api(code: .known(.modelUnavailable), message: "Add a model key first.", status: 503)))
        rig.model.confirmEdit(in: try await rig.context())
        try await waitUntil { rig.model.text == "Add a dark mode." }
        // The rewind went through, so the edit doesn't come back: only its text does.
        #expect(rig.model.edit == nil)
        #expect(rig.model.notice != nil)
    }

    @Test func aRefusedRewindBringsTheEditBackToTryAgain() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        rig.model.text = "My draft"
        rig.model.beginEditing(entry: "3", text: "Add a dark mode.", laterMessages: 1, in: rig.session)
        rig.service.onNext(.rewind, .fail(.refusal(.sessionNotIdle)))
        rig.model.confirmEdit(in: try await rig.context())
        try await waitUntil { rig.model.edit != nil }
        #expect(rig.model.edit?.entry == "3")
        #expect(rig.model.text == "Add a dark mode.")
        #expect(rig.model.notice == ComposerModel.message(for: ServiceError.refusal(.sessionNotIdle)))
        #expect(rig.sent.isEmpty)

        rig.model.confirmEdit(in: try await rig.context())
        try await waitUntil { rig.sent.count == 1 }
        let rewinds = rig.service.calls(to: .rewind)
        #expect(rewinds.count == 2)
        #expect(Set(rewinds).count == 1, "the same rewind, under the same operation ID")
        #expect(rig.model.text == "My draft")
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerOutboxTests {
    @Test func aSecondMessageWhileTheFirstIsStillInTheOutboxSteers() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        let context = try await rig.context()
        #expect(!context.isBusy)
        let first = rig.service.holdNext(.submitMessage)
        rig.model.text = "Fix the header"
        rig.model.send(in: context)
        await first.arrived()

        rig.model.text = "Also the footer"
        rig.model.send(in: context)
        first.release()
        try await waitUntil { rig.sent.count == 2 }
        await rig.outbox.waitUntilIdle()
        #expect(rig.sent.map(\.text) == ["Fix the header", "Also the footer"])
        #expect(rig.sent.map(\.mode) == [.reject, .steer])
        #expect(rig.model.text.isEmpty)
        #expect(rig.model.notice == nil)
    }

    @Test func aTakenBackPillStaysHiddenUntilTheSessionDropsIt() async throws {
        let rig = ComposerRig(retryingWithQueued)
        let context = try await rig.context()
        #expect(rig.model.waiting(in: context) == [queuedMessage])
        rig.model.takeBack(queuedMessage, in: context)
        try await waitUntil { rig.cancels.count == 1 && rig.model.cancels.isEmpty }
        // The session this screen holds still lists the message until its next update.
        #expect(context.waiting == [queuedMessage])
        #expect(rig.model.waiting(in: context).isEmpty)
        #expect(try await rig.model.waiting(in: rig.context()).isEmpty)
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerImageTests {
    @Test func atMostFiveImagesFit() async throws {
        let rig = ComposerRig()
        let png = pngData(width: 64, height: 48)
        rig.model.addImages(Array(repeating: { png }, count: 7))
        #expect(rig.model.images.count == AttachmentLimits.perMessage)
        #expect(rig.model.notice == nil)
        #expect(rig.model.imageRoom == 0)
        try await waitUntil { rig.model.images.allSatisfy { $0.upload != nil } }
        #expect(Set(rig.model.images.map(\.id)).count == 5)
    }

    @Test func imagesMustBeReadyAndTextIsStillRequired() async throws {
        let rig = ComposerRig(SampleState.darkModeChat)
        let gate = AsyncStream<Void>.makeStream()
        rig.model.addImages([{
            for await _ in gate.stream { break }
            return pngData(width: 64, height: 48)
        }])
        let context = try await rig.context()
        #expect(rig.model.trailingAction(in: context) == .sendDisabled)
        rig.model.text = "Here is the 429 body"
        #expect(rig.model.trailingAction(in: context) == .sendDisabled)
        gate.continuation.yield()
        try await waitUntil { rig.model.trailingAction(in: context) == .sendEnabled }

        rig.model.send(in: context)
        try await waitUntil { rig.sent.count == 1 }
        let uploads = rig.service.calls(to: .uploadAttachment)
        #expect(uploads.count == 2)
        #expect(rig.sent.first?.attachments?.count == 1)
    }

    @Test func imageMakerScalesLargePhotosDownWithoutEnlargingSmallOnes() async throws {
        let files = try await ComposerImageMaker.make(from: pngData(width: 4032, height: 3024))
        let size = try #require(ComposerImageMaker.pixelSize(of: files.model.data))
        #expect(max(size.width, size.height) == CGFloat(AttachmentLimits.modelEdge))
        #expect(files.model.data.count <= AttachmentLimits.modelBytes)
        #expect([.jpeg, .png].contains(files.model.mediaType))
        let original = try #require(files.original)
        #expect(original.data.count <= AttachmentLimits.originalBytes)
        #expect(ComposerImageMaker.pixelSize(of: original.data) == CGSize(width: 4032, height: 3024))
        #expect(max(files.thumbnail.width, files.thumbnail.height) == ComposerImageMaker.thumbnailEdge)

        let small = try await ComposerImageMaker.make(from: pngData(width: 300, height: 200))
        #expect(ComposerImageMaker.pixelSize(of: small.model.data) == CGSize(width: 300, height: 200))
    }

    @Test func anImageThatCannotBeSentSaysWhy() {
        #expect(
            ComposerModel.message(for: ComposerImageError.unreadable) == "That image couldn't be read. Try another one.")
        #expect(
            ComposerModel.message(for: ComposerImageError.tooLarge)
                == "That image is too large to send. Try a smaller one.")
    }

    @Test func bytesThatAreNotAnImageAreRefused() async {
        await #expect(throws: ComposerImageError.unreadable) {
            try await ComposerImageMaker.make(from: Data("not an image".utf8))
        }
    }

    /// Noise doesn't compress, so the copy has to give up quality, then size.
    @Test func anImageKeepsItsTransparencyAndIsShrunkUntilItFits() async throws {
        let clear = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 30)).pngData { context in
            context.fill(CGRect(x: 0, y: 0, width: 20, height: 30))
        }
        #expect(try await ComposerImageMaker.make(from: clear).model.mediaType == .png)

        // Every channel on or off at random: over the limit at each JPEG quality until the image is smaller.
        let side = AttachmentLimits.modelEdge
        var pixels = Data(count: side * side * 4)
        pixels.withUnsafeMutableBytes { bytes in
            arc4random_buf(bytes.baseAddress, bytes.count)
            let words = bytes.bindMemory(to: UInt64.self)
            for word in words.indices { words[word] = (words[word] & 0x0101_0101_0101_0101) * 255 }
        }
        let provider = try #require(CGDataProvider(data: pixels as CFData))
        let noise = try #require(CGImage(
            width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: provider, decode: nil, shouldInterpolate: false, intent: .defaultIntent))
        let model = try await ComposerImageMaker.make(from: encoded(noise, as: .png)).model
        #expect(model.mediaType == .jpeg)
        #expect(model.data.count <= AttachmentLimits.modelBytes)
        let size = try #require(ComposerImageMaker.pixelSize(of: model.data))
        #expect(size.width < CGFloat(AttachmentLimits.modelEdge))
    }

    @Test func aHEICPhotoIsConvertedAndLosesItsLocation() async throws {
        let image = try #require(UIImage(data: pngData(width: 320, height: 240))?.cgImage)
        let place = [kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 12.97, kCGImagePropertyGPSLongitude: 77.59]]
        for type in [UTType.heic, .jpeg] {
            let photo = try encoded(image, as: type, place as CFDictionary)
            #expect(gps(photo) != nil)
            let files = try await ComposerImageMaker.make(from: photo)
            for file in [files.model, try #require(files.original)] {
                #expect(file.mediaType == .jpeg)
                #expect(file.data.starts(with: [0xFF, 0xD8]))
                #expect(gps(file.data) == nil)
            }
        }
    }

    private func encoded(_ image: CGImage, as type: UTType, _ properties: CFDictionary? = nil) throws -> Data {
        let output = NSMutableData()
        let destination = try #require(CGImageDestinationCreateWithData(output, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(destination, image, properties)
        #expect(CGImageDestinationFinalize(destination))
        return output as Data
    }

    private func gps(_ data: Data) -> Any? {
        let source = CGImageSourceCreateWithData(data as CFData, nil)
        let properties = source.flatMap { CGImageSourceCopyPropertiesAtIndex($0, 0, nil) as? [CFString: Any] }
        return properties?[kCGImagePropertyGPSDictionary]
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerVoiceTests {
    private static var script: ScriptedTranscriber {
        ScriptedTranscriber(
            [.level(0.5), .words(settled: "Also retry on 502", volatile: " and 503")],
            final: "Also retry on 502 and 503.")
    }

    @Test func wordsShowAsTheyAreHeardAndDoneKeepsThem() async throws {
        let transcriber = Self.script
        let rig = ComposerRig(transcriber: transcriber)
        rig.model.text = "Note:"
        rig.model.startListening()
        try await waitUntil { rig.model.listening?.volatile == " and 503" }
        #expect(rig.model.listening?.fullText == "Note: Also retry on 502 and 503")
        #expect(rig.model.wave.heard == 1)
        #expect(rig.model.trailingAction(in: try await rig.context()) == .sendDisabled)

        await rig.model.finishListening()
        #expect(rig.model.listening == nil)
        #expect(rig.model.text == "Note: Also retry on 502 and 503.")
        #expect(transcriber.log == ["start", "finish"])
        #expect(rig.sent.isEmpty)
    }

    @Test func cancelThrowsTheWordsAway() async throws {
        let transcriber = Self.script
        let rig = ComposerRig(transcriber: transcriber)
        rig.model.text = "Note:"
        rig.model.startListening()
        try await waitUntil { rig.model.listening?.settled == "Also retry on 502" }
        rig.model.cancelListening()
        #expect(rig.model.listening == nil)
        #expect(rig.model.text == "Note:")
        try await waitUntil { transcriber.log == ["start", "cancel"] }
    }

    @Test func leavingWhileDictationGetsReadyStopsItOnceItListens() async throws {
        let startup = SampleGate()
        let transcriber = ScriptedTranscriber(
            [.words(settled: "", volatile: "Heard after leaving")], final: "", startup: startup)
        let rig = ComposerRig(transcriber: transcriber)
        rig.model.text = "Note:"
        rig.model.startListening()
        await startup.arrived()
        // The person leaves the chat, and its composer ends the dictation: nothing is listening yet to be stopped.
        let leaving = Task { await rig.model.finishListening() }
        try await waitUntil { transcriber.log == ["start", "finish"] }
        startup.release()
        await leaving.value
        #expect(transcriber.log == ["start", "finish", "finish"], "stopped again once it had started")
        #expect(rig.model.listening == nil)
        #expect(rig.model.text == "Note:")
        #expect(rig.model.notice == nil)
    }

    @Test func cancellingWhileDictationGetsReadyStopsItOnceItListens() async throws {
        let startup = SampleGate()
        let transcriber = ScriptedTranscriber([.words(settled: "Too late", volatile: "")], final: "", startup: startup)
        let rig = ComposerRig(transcriber: transcriber)
        rig.model.text = "Note:"
        rig.model.startListening()
        await startup.arrived()
        // ✕ stops a transcriber that has nothing to stop yet. Cancelling the start lets the gate go, so the scripted
        // transcriber starts listening after all, as one that was past its own checks would: it is stopped again.
        rig.model.cancelListening()
        try await waitUntil { transcriber.log == ["start", "cancel", "cancel"] }
        #expect(rig.model.listening == nil)
        #expect(rig.model.text == "Note:")
    }

    @Test(arguments: [
        (.microphoneDenied, TranscriptionError.microphoneDenied.message),
        (.unavailable, "Dictation isn't available on this iPhone."),
        (.unsupportedLanguage, "Dictation doesn't support your iPhone's language yet."),
    ] as [(TranscriptionError, String)])
    func dictationThatCannotStartSaysWhy(error: TranscriptionError, notice: String) async throws {
        let rig = ComposerRig(transcriber: ScriptedTranscriber([], final: "", failure: error))
        rig.model.startListening()
        try await waitUntil { rig.model.listening == nil }
        #expect(rig.model.notice == notice)
    }
}

/// The wave's level meter, on made-up loudness: a quiet room at -62 dB and voices at different distances.
@Suite struct VoiceMeterTests {
    /// Feeds one level a slot, as the microphone does, and returns the last level.
    private func settle(_ meter: inout VoiceMeter, at decibels: Float, slots: Int) -> Double {
        var last = 0.0
        for _ in 0..<slots { last = meter.level(decibels: decibels) }
        return last
    }

    @Test func aQuietRoomLeavesTheWaveFlat() {
        var meter = VoiceMeter()
        let settled = settle(&meter, at: -62, slots: 20)
        #expect(settled == 0)
        // The room's own flutter stays under the margin.
        let flutter = meter.level(decibels: -58)
        #expect(flutter == 0)
    }

    @Test func aSoftVoiceStillLiftsTheBars() {
        var meter = VoiceMeter()
        _ = settle(&meter, at: -62, slots: 20)
        // 20 dB over the room: on a fixed scale (-50 to 0 dB) this was 0.16, a bar barely off the floor.
        let soft = meter.level(decibels: -42)
        #expect(soft > 0.6)
    }

    @Test func aBarIsItsShareOfTheLoudestTheVoiceHasBeen() {
        var meter = VoiceMeter()
        _ = settle(&meter, at: -62, slots: 20)
        let loud = meter.level(decibels: -20)
        #expect(loud == 1)
        // 6 dB down is half as loud, and half the bar: syllables differ in height instead of all standing full.
        let softer = meter.level(decibels: -26)
        #expect(softer > 0.45 && softer < 0.55)
        let softest = meter.level(decibels: -35)
        #expect(softest > 0.15 && softest < 0.25)
        // A pause between words drops back to nothing.
        let pause = meter.level(decibels: -62)
        #expect(pause == 0)
    }

    @Test func oneLoudNoiseDoesNotFlattenWhatFollows() {
        var meter = VoiceMeter()
        _ = settle(&meter, at: -62, slots: 20)
        _ = meter.level(decibels: -5)
        let justAfter = meter.level(decibels: -30)
        #expect(justAfter < 0.1)
        // Five seconds on, the same voice lifts its bars again.
        _ = settle(&meter, at: -62, slots: Int(5 / VoiceMeter.slot))
        let later = meter.level(decibels: -30)
        #expect(later > 0.5)
    }

    @Test func aLevelComesOncePerSlotOfAudioHoweverTheSamplesAreCut() {
        // 60 ms at 48 kHz is 2,880 samples. Buffers of 1,024 complete a slot on the third, and again on the sixth.
        var short = VoiceMeter()
        let counts = (0..<6).map { _ in short.hear(Array(repeating: 0.1, count: 1024), sampleRate: 48_000).count }
        #expect(counts == [0, 0, 1, 0, 0, 1])
        // One buffer of a tenth of a second holds a whole slot, and two of them hold three.
        var long = VoiceMeter()
        let first = long.hear(Array(repeating: 0.1, count: 4800), sampleRate: 48_000)
        let second = long.hear(Array(repeating: 0.1, count: 4800), sampleRate: 48_000)
        #expect(first.count == 1)
        #expect(second.count == 2)
        #expect(long.hear([], sampleRate: 48_000).isEmpty)
    }
}

/// The wave's track on a made-up clock, with bars of 60 ms.
@Suite struct VoiceWaveTrackTests {
    @Test func theWaveRunsByTheClockHoweverLateALevelArrives() {
        let track = DSVoiceWaveTrack()
        // The first bar's sound ran from 100.00 to 100.06 and its level arrived at once.
        track.hear(0.5, at: 100.06)
        #expect(abs(track.head(at: 100.06) - 1) < 0.000_1)
        // The next two arrive together and late, as one long buffer hands them over: the wave keeps its pace, moved
        // by less than a fifth of a bar.
        track.hear(0.6, at: 100.25)
        track.hear(0.7, at: 100.25)
        #expect(abs(track.head(at: 100.25) - 0.25 / 0.06) < 0.2)
        #expect(track.heard == 3)
    }

    @Test func aSoundThatRunsSlowIsFollowed() {
        // Every level comes 6 ms later than the clock says it should: the newest bar still lands where it is drawn.
        let track = DSVoiceWaveTrack()
        var arrival = 100.0
        for _ in 0..<200 {
            arrival += 0.066
            track.hear(0.5, at: arrival)
        }
        #expect(abs(track.head(at: arrival) - 200) < 2.5)
    }

    @Test func barsClampOutOfRangeAndEvictOldestPastCapacity() throws {
        let track = DSVoiceWaveTrack()
        track.hear(0.5, at: 100.06)
        track.hear(2, at: 100.12)
        let first = try #require(track.bar(0, at: 100.16))
        #expect(first.level == 0.5)
        #expect(abs(first.age - 0.1) < 0.000_1)
        #expect(track.bar(1, at: 100.16)?.level == 1)
        #expect(track.bar(2, at: 100.16) == nil)
        #expect(track.bar(-1, at: 100.16) == nil)

        let overflow = DSVoiceWaveTrack()
        let count = DSVoiceWaveTrack.capacity + 1
        for index in 0..<count { overflow.hear(Double(index) / Double(count), at: 100 + Double(index + 1) * 0.06) }
        #expect(overflow.heard == count)
        #expect(overflow.bar(0, at: 200) == nil)
        #expect(overflow.bar(count - 1, at: 200)?.level == Double(count - 1) / Double(count))
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ComposerSteerTests {
    @Test func aSteerShowsInTheTranscriptBeforeTheServerAnswers() async throws {
        let rig = ComposerRig()
        let context = try await rig.context()
        let held = rig.service.holdNext(.submitMessage)
        rig.model.text = "Also retry on 502."
        rig.model.send(in: context)
        let sending = rig.model.steers(in: context)
        #expect(sending.map(\.text) == ["Also retry on 502."])
        #expect(sending.map(\.state) == [.sending])
        // Its line over the composer is gone: the bubble says it instead.
        await held.arrived()
        #expect(rig.model.sending(in: context).isEmpty)

        held.release()
        await rig.outbox.waitUntilIdle()
        // Accepted, and not listed by the session this screen holds yet: still a bubble while the agent works.
        #expect(rig.model.steers(in: context).map(\.state) == [.unlisted])
        let listed = try await rig.context()
        #expect(rig.model.steers(in: listed).map(\.state) == [.waiting])
        #expect(rig.model.waiting(in: listed).isEmpty)
    }

    @Test func aSteerWithNoAnswerSaysSo() async throws {
        let rig = ComposerRig(sleep: { _ in try await Task.sleep(for: .seconds(30)) })
        let context = try await rig.context()
        rig.service.onNext(.submitMessage, .fail(.noAnswer))
        rig.model.text = "Also retry on 502."
        rig.model.send(in: context)
        try await waitUntil { rig.model.steers(in: context).first?.state == .noAnswer }
        #expect(rig.model.sending(in: context).isEmpty)
    }

    @Test func aRefusedSteerLeavesTheChatAndComesBack() async throws {
        let rig = ComposerRig()
        let context = try await rig.context()
        rig.service.onNext(.submitMessage, .fail(.refusal(.inputQueueFull)))
        rig.model.text = "Also retry on 502."
        rig.model.send(in: context)
        try await waitUntil { rig.model.text == "Also retry on 502." }
        #expect(rig.model.notice != nil)
        #expect(rig.model.steers(in: context).isEmpty)
    }

    @Test func steersTheSessionListsShowWithoutThisPhoneSendingThem() {
        // Another device's steer, or one sent before a relaunch; never a follow-up or a message the server wrote.
        let other = Sample.pendingInput("Cap it at three.", run: "run-other")
        let answer = Sample.pendingInput(
            "Declined.", from: .question(Sample.question(state: .declined)), run: "run-answer")
        let context = ComposerContext(
            session: SampleState.retryChat.changing { $0.pending = [other, queuedMessage, answer] })
        let rig = ComposerRig()
        #expect(rig.model.steerLog.steers.isEmpty)
        let steers = rig.model.steers(in: context)
        #expect(steers.map(\.operationId) == [other.operationId])
        #expect(steers.map(\.state) == [.waiting])
    }

    @Test func theStripListsOnlyQueuedMessages() {
        let unknown = PendingInput(
            operationId: "op-later", runId: "run-later", mode: Open(rawValue: "later"), status: Open(.queued),
            text: "Some new mode.", attachments: [])
        let read = Sample.pendingInput("Read already.", mode: .followUp, status: .running, run: "run-read")
        let context = ComposerContext(
            session: SampleState.retryChat.changing { $0.pending = [waitingMessage, queuedMessage, unknown, read] })
        let rig = ComposerRig()
        #expect(rig.model.waiting(in: context) == [queuedMessage, unknown])
    }

    @Test func takingBackFromTheBubbleReturnsTheTextAndRemovesIt() async throws {
        let rig = ComposerRig(retryingWithWaiting)
        let context = try await rig.context()
        #expect(rig.model.steers(in: context).map(\.operationId) == [waitingMessage.operationId])
        rig.model.takeBack(steer: waitingMessage.operationId, in: context)
        #expect(rig.model.steers(in: context).isEmpty)
        try await waitUntil { rig.model.text == "Cap the wait at 60 seconds." }
        #expect(rig.model.steerLog.steers.isEmpty)
        #expect(rig.cancels.map(\.runId) == ["run-steer"])
    }

    @Test func discardingFromTheBubbleDropsIt() async throws {
        let rig = ComposerRig(retryingWithWaiting)
        let context = try await rig.context()
        rig.model.discard(steer: waitingMessage.operationId, in: context)
        try await waitUntil { rig.cancels.count == 1 && rig.model.cancels.isEmpty }
        #expect(rig.model.text.isEmpty)
        #expect(rig.model.steerLog.steers.isEmpty)
    }

    @Test func stopReturnsWaitingSteersToTheComposer() async throws {
        let rig = ComposerRig(retryingWithWaiting)
        let context = try await rig.context()
        rig.model.stop(in: context)
        try await waitUntil { rig.model.text == "Cap the wait at 60 seconds." }
        #expect(rig.model.steerLog.steers.isEmpty)
        #expect(try await rig.model.steers(in: rig.context()).isEmpty)
    }
}
