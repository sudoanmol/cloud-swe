import SwiftUI

/// Docked request cards shown above the composer inside `ChatScreen`'s `requests` slot when the agent has an open
/// question (`10 Chat question`) or secret request (`11 Secret request`). Renders nothing once all pending requests
/// are answered or declined (`10b Question answered`).
///
/// The parent dock (`ChatScreen`) already provides outer horizontal margins (`DSSpacing.dockMargin`), so this view
/// adds none.
struct RequestsDock: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// Where the app keeps each chat's request model and counts what is open. Absent in the gallery.
    @Environment(InboxRequests.self) private var inbox: InboxRequests?
    @Environment(Navigator.self) private var navigator: Navigator?

    let sessionID: SessionID
    let questions: [Question]
    let secretRequests: [SecretRequest]

    /// The model made for this dock, used when the app keeps none or the caller gave one.
    @State private var ownModel: RequestsModel
    private let usesGivenModel: Bool
    /// What the card and the room above it measure now, so the card never grows over the chat's header.
    @State private var room = CardRoom()

    /// Standard initializer used by `ChatScreen` and live wiring.
    init(
        sessionID: SessionID,
        questions: [Question],
        secretRequests: [SecretRequest],
        service: any CloudService
    ) {
        self.sessionID = sessionID
        self.questions = questions
        self.secretRequests = secretRequests
        usesGivenModel = false
        _ownModel = State(initialValue: RequestsModel(sessionID: sessionID, service: service))
    }

    /// Initializer taking a pre-configured `RequestsModel` (used by the gallery and tests to stage drafts/states).
    init(
        model: RequestsModel,
        questions: [Question],
        secretRequests: [SecretRequest]
    ) {
        self.sessionID = model.sessionID
        self.questions = questions
        self.secretRequests = secretRequests
        usesGivenModel = true
        _ownModel = State(initialValue: model)
    }

    /// The chat's model from the app, so a draft and a send on its way outlive leaving the chat.
    private var model: RequestsModel {
        if !usesGivenModel, let inbox { return inbox.model(for: sessionID) }
        return ownModel
    }

    var body: some View {
        let model = model
        let statusBar = Self.statusBarHeight
        let active = model.pendingItems(
            questions: questions, secretRequests: secretRequests, focus: navigator?.focusedRequest
        ).first

        Group {
            if let active {
                card(for: active, model: model)
                    .id(active.id)
                    .environment(\.requestScrollCap, room.scrollCap)
                    .onGeometryChange(for: CardRoom.Frame.self) { proxy in
                        CardRoom.Frame(
                            height: proxy.size.height,
                            above: CardRoom.room(cardBottom: proxy.frame(in: .global).maxY, statusBarHeight: statusBar))
                    } action: { room.frame = $0 }
                    .onPreferenceChange(ScrollHeightKey.self) { room.scrollHeight = $0 }
            }
        }
        .animation(DSMotion.adaptive(DSMotion.standard, reduceMotion: reduceMotion), value: active?.id)
        .onChange(of: syncKey, initial: true) { _, _ in
            model.sync(sessionID: sessionID, questions: questions, secretRequests: secretRequests)
        }
        .onDisappear {
            model.leave()
            navigator?.focusedRequest = nil
        }
    }

    /// The window's top safe area, which is where the chat's header starts. The card's own `safeAreaInsets.top` was
    /// used before and let the card grow up under the title pill with the keyboard up: inside the chat's bottom
    /// inset it is not the status bar's height.
    private static var statusBarHeight: CGFloat {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let window = scenes.first { $0.activationState == .foregroundActive }?.keyWindow ?? scenes.first?.keyWindow
        return window?.safeAreaInsets.top ?? 0
    }

    @ViewBuilder private func card(for item: PendingRequestItem, model: RequestsModel) -> some View {
        switch item {
        case .question(let question): QuestionRequestCard(question: question, model: model)
        case .secret(let secret): SecretRequestCard(request: secret, model: model)
        }
    }

    private var syncKey: SyncKey {
        SyncKey(
            sessionID: sessionID,
            pendingQuestionIDs: questions.filter { $0.state == .pending }.map(\.id),
            pendingSecretIDs: secretRequests.filter { $0.state.known == .pending }.map(\.id)
        )
    }

    private struct SyncKey: Equatable {
        let sessionID: SessionID
        let pendingQuestionIDs: [QuestionID]
        let pendingSecretIDs: [SecretRequestID]
    }
}

/// How much of a request card the scrolling middle may take. The dock measures the card and the room above it, and
/// hands over the room's share, so with the keyboard up the card stays below the chat's header and scrolls inside.
nonisolated struct CardRoom: Equatable {
    struct Frame: Equatable {
        /// The whole card.
        var height: CGFloat = 0
        /// From just under the chat's header to the card's bottom edge, which does not move as the card grows.
        var above: CGFloat = 0
    }

    /// The chat header's row below the status bar, and some air, which the card may not cover. The title pill is two
    /// lines tall (about 46 pt) and sits 4 pt down, so the air is about 10 pt.
    static let headerClearance = DSSize.circleButton + DSSpacing.xxs + DSSpacing.md

    /// From just under the chat's header to the card's bottom edge, in the window's coordinates.
    static func room(cardBottom: CGFloat, statusBarHeight: CGFloat) -> CGFloat {
        cardBottom - statusBarHeight - headerClearance
    }

    /// The least the scrolling middle gets, so an option is still reachable.
    static let minimumScroll: CGFloat = 96

    var frame = Frame()
    /// The height of the card's scrolling middle now.
    var scrollHeight: CGFloat = 0

    /// What the scrolling middle may be so that the card fits above its bottom edge: all the room, less the title,
    /// the buttons and the padding that don't scroll. Nil until the card has been measured.
    var scrollCap: CGFloat? {
        guard frame.height > 0 else { return nil }
        return max(Self.minimumScroll, frame.above - (frame.height - scrollHeight))
    }
}

private struct RequestScrollCapKey: EnvironmentKey {
    static let defaultValue: CGFloat? = nil
}

private struct ScrollHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

extension EnvironmentValues {
    fileprivate(set) var requestScrollCap: CGFloat? {
        get { self[RequestScrollCapKey.self] }
        set { self[RequestScrollCapKey.self] = newValue }
    }
}

/// Shrink-wraps its content to its natural height up to `maxHeight` (or less, when the dock says the card would
/// cover the chat's header), then scrolls vertically without stealing focus or expanding into empty space.
struct BoundedCardScrollView<Content: View>: View {
    let maxHeight: CGFloat
    let content: Content

    @Environment(\.requestScrollCap) private var cap
    @State private var contentHeight: CGFloat?

    init(maxHeight: CGFloat, @ViewBuilder content: () -> Content) {
        self.maxHeight = maxHeight
        self.content = content()
    }

    var body: some View {
        ScrollView {
            content
                .onGeometryChange(for: CGFloat.self) { proxy in
                    proxy.size.height
                } action: { newHeight in
                    if newHeight > 0 {
                        contentHeight = newHeight
                    }
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: contentHeight.map { min($0, cap.map { min(maxHeight, $0) } ?? maxHeight) })
        .background {
            GeometryReader { proxy in
                Color.clear.preference(key: ScrollHeightKey.self, value: proxy.size.height)
            }
        }
    }
}

/// Wrapping flow layout for host chips and the "+ Add host" button inside `SecretRequestCard`.
nonisolated struct WrappingFlowLayout: Layout {
    var horizontalSpacing: CGFloat = 8
    var verticalSpacing: CGFloat = 4

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let maxWidth = proposal.width ?? .infinity
        let placement = place(subviews: subviews, maxWidth: maxWidth)
        return placement.size
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        let placement = place(subviews: subviews, maxWidth: bounds.width)
        for (index, subview) in subviews.enumerated() where placement.origins.indices.contains(index) {
            let origin = placement.origins[index]
            subview.place(
                at: CGPoint(x: bounds.minX + origin.x, y: bounds.minY + origin.y),
                proposal: ProposedViewSize(width: bounds.width, height: nil)
            )
        }
    }

    private func place(subviews: Subviews, maxWidth: CGFloat) -> (size: CGSize, origins: [CGPoint]) {
        var origins: [CGPoint] = []
        origins.reserveCapacity(subviews.count)

        var x: CGFloat = 0
        var y: CGFloat = 0
        var rowHeight: CGFloat = 0
        var widestRow: CGFloat = 0

        for subview in subviews {
            let size = subview.sizeThatFits(ProposedViewSize(width: maxWidth, height: nil))
            if x > 0 && x + size.width > maxWidth {
                x = 0
                y += rowHeight + verticalSpacing
                rowHeight = 0
            }
            origins.append(CGPoint(x: x, y: y))
            x += size.width + horizontalSpacing
            widestRow = max(widestRow, x - horizontalSpacing)
            rowHeight = max(rowHeight, size.height)
        }

        let totalWidth = maxWidth.isFinite ? maxWidth : widestRow
        let totalHeight = y + rowHeight
        return (CGSize(width: totalWidth, height: totalHeight), origins)
    }
}
