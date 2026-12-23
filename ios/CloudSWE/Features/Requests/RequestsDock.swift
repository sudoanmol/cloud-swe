import SwiftUI

/// The chat's open question or secret request as a card over the composer, one at a time. Nothing once each is
/// answered or declined.
struct RequestsDock: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(Navigator.self) private var navigator

    let model: RequestsModel
    let session: Session

    /// What the card and the room above it measure now, so the card never grows over the chat's header.
    @State private var room = CardRoom()

    var body: some View {
        let statusBar = Self.statusBarHeight
        let active = model.pendingItems(in: session, focus: navigator.focusedRequest).first

        Group {
            if let active {
                card(for: active)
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
        .onChange(of: session.pendingRequests.map(\.id), initial: true) { model.sync(with: session) }
        .onDisappear {
            model.leave()
            navigator.focusedRequest = nil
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

    @ViewBuilder private func card(for item: InboxItem.Request) -> some View {
        switch item {
        case .question(let question): QuestionRequestCard(question: question, model: model)
        case .secret(let secret): SecretRequestCard(request: secret, model: model)
        }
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
    static let headerClearance = DSSize.circleButton + DSSpacing.xs + DSSpacing.md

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

private struct ScrollHeightKey: PreferenceKey {
    static let defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) { value = max(value, nextValue()) }
}

extension EnvironmentValues {
    @Entry fileprivate var requestScrollCap: CGFloat?
}

/// As tall as its content up to `maxHeight` (or less, when the dock says the card would cover the chat's header), then
/// it scrolls.
struct BoundedCardScrollView<Content: View>: View {
    let maxHeight: CGFloat
    @ViewBuilder let content: Content

    @Environment(\.requestScrollCap) private var cap
    @State private var contentHeight: CGFloat?

    var body: some View {
        ScrollView {
            content
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { height in
                    if height > 0 { contentHeight = height }
                }
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(height: contentHeight.map { min($0, maxHeight, cap ?? .infinity) })
        .background {
            GeometryReader { proxy in
                Color.clear.preference(key: ScrollHeightKey.self, value: proxy.size.height)
            }
        }
    }
}
