import SwiftUI

/// How tall the transcript's rows are, and how much of the transcript shows between the header and the dock.
/// Both change on every streamed word. The chat's own body never reads them, so rows growing redraw only `PinRoom`:
/// kept in the chat's state, each word drew the whole chat a second time.
@Observable
final class TranscriptHeights {
    var rows: CGFloat = 0
    var visible: CGFloat = 0
}

/// The room that lets a message just sent sit at the top with its reply still short.
struct PinRoom: View {
    let pin: TranscriptPin
    let heights: TranscriptHeights

    var body: some View {
        Color.clear
            .frame(height: pin.room(rowsHeight: heights.rows, visibleHeight: heights.visible))
            .accessibilityHidden(true)
    }
}

/// What the chat hands down to its rows, its replies and its dock, made once. Each closure here calls the newest one
/// the chat set, so the views that hold them see the same value on every pass and aren't drawn again for it: a new
/// closure on every pass redrew every reply and the composer on each streamed word.
final class ChatHooks {
    var open: (URL) -> OpenURLAction.Result = { _ in .systemAction }
    var follow: () -> Void = {}
    var actions: TranscriptActions?

    private(set) lazy var openURL = OpenURLAction { [unowned self] url in open(url) }
    private(set) lazy var followLatest: @MainActor () -> Void = { [unowned self] in follow() }
    private var forwarding: TranscriptActions?

    /// The rows' actions. `edit` is always set here: the chat takes it out while editing isn't offered.
    ///
    /// - Parameter image: fetches an image from the chat's one cache, so the first one given serves every pass.
    func rowActions(image: @escaping (ImageRef) async throws -> UIImage) -> TranscriptActions {
        if let forwarding { return forwarding }
        let made = TranscriptActions(
            openTool: { [unowned self] in actions?.openTool($0) },
            edit: { [unowned self] in actions?.edit?($0, $1) },
            quote: { [unowned self] in actions?.quote($0) },
            retry: { [unowned self] in actions?.retry() },
            updateKey: { [unowned self] in actions?.updateKey() },
            newChat: { [unowned self] in actions?.newChat() },
            image: image,
            takeBack: { [unowned self] in actions?.takeBack($0) },
            discard: { [unowned self] in actions?.discard($0) },
            toggle: { [unowned self] in actions?.toggle($0) })
        forwarding = made
        return made
    }

    private var images: ToolImageCache?

    /// The images messages sent, fetched once each while the chat is open.
    func images(service: any CloudService, session: SessionID) -> ToolImageCache {
        if let images { return images }
        let cache = ToolImageCache(service: service, session: session)
        images = cache
        return cache
    }
}

/// What decides when the page before the first held entry is asked for.
struct OlderPage: Hashable {
    let before: EntryID?
    let isLive: Bool
}

extension EnvironmentValues {
    /// Scrolls the chat to its newest row and keeps following. The chat hands it to its dock, so the composer can
    /// follow a message the person sends. Elsewhere it does nothing.
    @Entry var followLatest: @MainActor () -> Void = {}
}

/// True while the person types into a card in the chat's dock: a question's own answer or note, a secret's value or a
/// host. The chat hides its composer meanwhile. With the keyboard up the card needs that room: without it, the hosts a
/// secret goes to scrolled out of sight while its value was typed.
struct DockTypingKey: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}
