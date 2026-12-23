import SwiftUI
import Testing

@testable import CloudSWE

/// The chat as the person has it: the whole screen over a sample chat.
private final class ChatRig {
    let service = SampleService(.chats)
    let app: AppModel
    let chat: ChatModel
    let screen: OnScreen
    let conversation: ConversationRef
    private let folder = TemporaryFolder()

    /// - Parameter inShell: the whole signed-in app around the chat, which shows its alerts.
    init(
        _ session: Session, place: TranscriptPlace = .init(), inShell: Bool = false,
        setUp: (SampleService) -> Void = { _ in }
    ) {
        service.update { $0.store(session) }
        setUp(service)
        app = AppModel(service: service, outboxDirectory: folder.url)
        chat = app.chat(session.id)
        chat.place = place
        conversation = ConversationRef(session: session.id, conversation: session.activeConversationId)
        if inShell {
            app.navigator.show(chat: session.id)
            screen = OnScreen(AppShell(app: app).environment(\.scenePhase, .active))
        } else {
            screen = OnScreen(
                ChatHost(app: app, chat: chat).environment(app.navigator).environment(\.scenePhase, .active))
        }
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ChatOnScreenTests {
    private func failed(_ code: RunFailureCode) -> Session {
        SampleState.darkModeChat.changing { $0.run = Sample.failure(code, message: "", run: "run-dark") }
    }

    @Test func tryAgainSendsOnceAndARefusalSaysWhy() async throws {
        let rig = ChatRig(failed(.overloaded), inShell: true)
        rig.service.onNext(.submitMessage, .fail(.refusal(.modelUnavailable)))
        let button = try await rig.screen.find("Try again")
        _ = (button.accessibilityActivate(), button.accessibilityActivate())
        try await rig.screen.wait("the alert") { rig.screen.alert != nil }
        #expect(rig.screen.alert?.title == "Couldn't do that")
        #expect(rig.screen.alert?.message == "Add your API key in Settings, then try again.")
        await settle()
        #expect(rig.service.calls(to: .submitMessage).count == 1)
    }

    @Test func updateKeyOpensTheKeyOfTheChatsProvider() async throws {
        let rig = ChatRig(failed(.auth).changing { $0.model = Sample.model(Sample.carbon()) })
        try await rig.screen.press("Update key")
        #expect(rig.app.navigator.path == [.apiKey(Sample.carbon().provider)])
    }

    @Test func aChatOnScreenIsReadUpToItsNewestMessage() async throws {
        let rig = ChatRig(SampleState.darkModeChat)
        defer { rig.app.readState.reset() }
        let row = Sample.summary(id: rig.chat.id, updatedAt: .now.addingTimeInterval(3_600))
        try await rig.screen.wait { rig.chat.store?.session != nil }
        #expect(rig.app.readState.isUnread(row))
        rig.service.emit(.session(SampleState.darkModeChat.changing { $0.updatedAt = row.updatedAt }), to: rig.conversation)
        try await rig.screen.wait("the chat as read") { !rig.app.readState.isUnread(row) }
    }

    /// The row that loads the page stayed a spinner for good: nothing asked again.
    @Test func anOlderPageThatFailedIsAskedForAgainOnceConnected() async throws {
        let rig = ChatRig(SampleState.darkModeChat) { service in
            service.update { $0.pageSize = 2 }
            service.onNext(.history, .fail(.noAnswer))
        }
        try await rig.screen.wait("the first page") { rig.service.calls(to: .history).count == 1 }
        rig.service.drop(rig.conversation)
        try await rig.screen.wait("the page again") { rig.service.calls(to: .history).count == 2 }
    }

    @Test func aChatWhoseSavedRowIsGoneOpensAtItsEnd() async throws {
        let long = (1...60).map { Sample.user("Message \($0)", id: EntryID("\($0)")) }
        let rig = ChatRig(SampleState.darkModeChat, place: .init(anchor: .init(row: "edited-away", above: 0))) { service in
            service.update {
                $0.entries[SampleState.darkModeConversation] = long
                $0.pageSize = long.count
            }
        }
        try await rig.screen.find("You: Message 60")
        try await rig.screen.wait("the end") { rig.chat.place == TranscriptPlace() }
        #expect(rig.screen.element("Scroll to the newest message") == nil)
    }

    @Test func theToDoStripLeavesRoomForAnEditAndForAQueuedMessageOverTheKeyboard() async throws {
        let queued = Sample.pendingInput("Then run the full suite.", mode: .followUp, run: "run-queued")
        let rig = ChatRig(SampleState.retryChat.changing { $0.pending = [queued] })
        func shows() -> Bool { rig.screen.labels.contains { $0.contains("2 of 3") } }
        try await rig.screen.wait("the strip", for: shows)
        NotificationCenter.default.post(name: UIResponder.keyboardWillShowNotification, object: nil)
        try await rig.screen.wait("no strip over the keyboard") { !shows() }
        NotificationCenter.default.post(name: UIResponder.keyboardWillHideNotification, object: nil)
        try await rig.screen.wait("the strip again", for: shows)
        rig.chat.composer.beginEditing(entry: "1", text: "Edited", laterMessages: 1, in: rig.chat.id)
        try await rig.screen.wait("no strip while editing") { !shows() }
    }

    @Test func theComposersChipNamesTheModelAndOpensThePicker() async throws {
        let rig = ChatRig(SampleState.darkModeChat)
        await rig.app.catalogue.answer.refresh()
        try await rig.screen.press("Opus 5.6 Medium")
        #expect(rig.app.navigator.sheets == [.modelPicker])
        #expect(rig.app.navigator.panel == nil)
    }

    @Test func theToDoSheetFollowsTheChat() async throws {
        let service = SampleService(.chats)
        let store = ConversationStore(feed: service, conversation: SampleState.retryConversation)
        store.start()
        defer { store.stop() }
        let screen = OnScreen(TodosSheet(store: store).environment(Navigator()))
        try await screen.find("1 of 3 done")
        let done = Sample.todos.map { Sample.todo($0.id, $0.subject, status: .completed) }
        service.emit(.session(SampleState.retryChat.changing { $0.todos = done }), to: SampleState.retryConversation)
        try await screen.find("3 of 3 done")
        service.emit(.session(SampleState.retryChat.changing { $0.todos = [] }), to: SampleState.retryConversation)
        try await screen.find("No to-dos yet.")
    }
}

struct ChatPlaceholderTests {
    @Test func aChatThatCannotOpenSaysWhy() async throws {
        let signedOut = OnScreen(ChatPlaceholder(connection: .signedOut, retry: {}))
        try await signedOut.find("You're signed out")
        #expect(signedOut.labels.contains("Sign in again to see this chat."))
        #expect(!signedOut.labels.contains("Try again"))

        var retries = 0
        let refused = OnScreen(ChatPlaceholder(connection: .refused("No such chat."), retry: { retries += 1 }))
        try await refused.press("Try again")
        #expect(refused.labels == ["Couldn't open the chat", "No such chat.", "Try again"])
        #expect(retries == 1)
    }
}

struct ChatHeaderTests {
    @Test func theHeaderOnlyNamesTheChatUntilItsSessionArrives() async throws {
        let session = SampleState.darkModeChat
        let row = Sample.summary(id: session.id, title: session.title, repo: "sudoanmol/bubbles")
        let navigator = Navigator()
        func header(_ session: Session?) -> OnScreen {
            OnScreen(
                ChatHeader(session: session, listed: row, holdsUncertainTool: false) { Button("Rename") {} }
                    .environment(navigator))
        }
        let title = "Dark mode for the scoreboard, Done · bubbles"
        let waiting = header(nil)
        try await waiting.press(title)
        #expect(navigator.panel == nil)
        #expect(waiting.element("Chat actions")?.accessibilityTraits.contains(.notEnabled) == true)

        let open = header(session)
        try await open.press(title)
        #expect(navigator.panel == session.id)
        #expect(open.element("Chat actions")?.accessibilityTraits.contains(.notEnabled) == false)
    }
}

/// The app's life as a chat's connection sees it.
@Observable
private final class Life {
    var phase = ScenePhase.active
    var showsChat = true
}

private struct LivingChat: View {
    let store: ConversationStore
    let life: Life

    var body: some View {
        if life.showsChat {
            Color.clear.modifier(ChatConnectionWatch(store: store)).environment(\.scenePhase, life.phase)
        }
    }
}

@Suite(.timeLimit(.minutes(1)))
struct ChatConnectionWatchTests {
    @Test func theStreamIsOpenOnlyWhileTheChatIsOnScreenAndTheAppInFront() async throws {
        let feed = ConversationScriptedFeed()
        let life = Life()
        let store = ConversationStore(feed: feed, conversation: SampleState.retryConversation)
        let screen = OnScreen(LivingChat(store: store, life: life))
        try await screen.wait("the stream") { feed.opened.count == 1 }
        life.phase = .background
        try await screen.wait("the stream closed in the background") { feed.wasCancelled(0) }
        life.phase = .active
        try await screen.wait("the stream again") { feed.opened.count == 2 }
        life.showsChat = false
        try await screen.wait("the stream closed with the chat") { feed.wasCancelled(1) }
        #expect(feed.opened.count == 2)
    }
}

struct TranscriptRowsOnScreenTests {
    typealias S = TranscriptSamples

    private func actions(image: @escaping (ImageRef) async throws -> UIImage = { _ in UIImage() }) -> TranscriptActions {
        TranscriptActions(
            openTool: { _ in }, edit: nil, quote: { _ in }, retry: {}, updateKey: {}, newChat: {}, image: image)
    }

    private func screen(_ rows: [TranscriptRow]) -> OnScreen {
        OnScreen(VStack {
            ForEach(rows) { TranscriptRowView(row: $0, clock: { Sample.now }, actions: actions()) }
        })
    }

    @Test func voiceOverHearsWhoSpokeAndWhatOpens() async throws {
        let steer = TranscriptSteer(operationId: "op-steer", text: S.steer.text, images: [], state: .waiting)
        let messages = screen(
            TranscriptLayout.rows(
                entries: [Sample.user("Fix it.")], live: .idle, session: S.retrySession(), steers: [steer])
                + TranscriptLayout.rows(entries: S.flakyEntries, live: .idle, session: S.flakySession))
        try await messages.find("You: Fix it.")
        #expect(messages.labels.contains("You, steer, waiting to be read: \(S.steer.text)"))
        #expect(messages.labels.contains { $0.hasPrefix("Your answers: ") })

        for expanded in [false, true] {
            let done = S.retrySession(run: .completed("run-retry"))
            let rows = TranscriptLayout.rows(
                entries: S.retryDone, live: .idle, session: done,
                expanded: expanded ? ["fold-1", "t-2", "g-toolu_3"] : ["fold-1"])
            let work = screen(rows.filter { row in
                switch row.content {
                case .fold, .thought, .group: true
                default: false
                }
            })
            try await work.wait("the work") { work.labels.contains { $0.hasPrefix("Thought: ") } }
            let states = work.labels.compactMap { work.element($0) }.filter { $0.accessibilityHint?.isEmpty == false }
            #expect(states.count >= 3)
            #expect(states.compactMap(\.accessibilityValue).contains(expanded ? "Open" : "Closed"))
            #expect(states.allSatisfy { ["Open", "Closed"].contains($0.accessibilityValue) })
        }
    }

    @Test func aSteersImageIsAskedForAgainAsTheSteerMovesOn() async throws {
        let box = SteerBox()
        var asked = 0
        let screen = OnScreen(SteeredImage(box: box, actions: actions { _ in
            asked += 1
            if asked == 1 { throw ServiceError.noAnswer }
            return UIImage()
        }))
        try await screen.wait("the first try") { asked == 1 }
        box.steer = .waiting
        try await screen.wait("the second try") { asked == 2 }
        box.steer = .read
        try await Task.sleep(for: .milliseconds(100))
        #expect(asked == 2, "an image that loaded is kept")
    }

    @Test func aSentImageIsA56PointTileWithASymbolWhenItCannotLoad() async throws {
        let red = UIGraphicsImageRenderer(size: CGSize(width: 90, height: 60)).image { context in
            UIColor.red.setFill()
            context.fill(CGRect(x: 0, y: 0, width: 90, height: 60))
        }
        let loading = OnScreen(SteeredImage(box: SteerBox(), actions: actions { _ in
            try await Task.sleep(for: .seconds(60))
            return red
        }))
        let loaded = OnScreen(SteeredImage(box: SteerBox(), actions: actions { _ in red }))
        let failed = OnScreen(SteeredImage(box: SteerBox(), actions: actions { _ in throw ServiceError.noAnswer }))
        try await loaded.wait("the image") { loaded.redPoints > 0 }
        #expect((2_900...3_136).contains(loaded.redPoints), "56 by 56 points, less its round corners")
        try await failed.wait("the symbol") { failed.picture.pngData() != loading.picture.pngData() }
        #expect(failed.redPoints == 0 && loading.redPoints == 0)
    }
}

extension OnScreen {
    /// How much of the picture is pure red, in square points.
    fileprivate var redPoints: Int {
        guard let image = picture.cgImage else { return 0 }
        var pixels = [UInt8](repeating: 0, count: image.width * image.height * 4)
        let context = CGContext(
            data: &pixels, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
            space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)
        context?.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let red = stride(from: 0, to: pixels.count, by: 4).count { pixels[$0] > 240 && pixels[$0 + 1] < 60 && pixels[$0 + 2] < 60 }
        return red / Int(picture.scale * picture.scale)
    }
}

@Observable
private final class SteerBox {
    var steer = TranscriptRow.Steer.sending
}

private struct SteeredImage: View {
    let box: SteerBox
    let actions: TranscriptActions

    var body: some View {
        let image = ImageRef(attachmentId: "image-1", mediaType: Open(.png))
        TranscriptRowView(
            row: TranscriptRow(id: "steer-1", content: .user(text: "Look", images: [image]), entry: nil, steer: box.steer),
            clock: { Sample.now }, actions: actions)
    }
}
