import Foundation

/// Where a chat that is being started goes: on screen the moment Send is pressed, then replaced in place by the chat
/// once it exists. Like any chat, it sits on at most one stack.
extension Navigator {
    /// Send in New chat shows the chat at once, while it starts; a refusal takes the person back to New chat, where
    /// the draft and the reason are.
    func follow(_ newChat: NewChatModel) {
        newChat.onStarting = { [weak self] in self?.show(starting: $0) }
        newChat.onStartFailed = { [weak self] id, refused in self?.leave(starting: id, reopensNewChat: refused) }
    }

    /// Shows a chat being started: the Chats tab with only it open, every sheet and the panel closed, as
    /// `show(chat:)` does for a chat that exists.
    func show(starting id: OperationID) {
        focusedRequest = nil
        dismissSheets(from: 0)
        if panel != nil { dismissSheet() }
        tab = .chats
        paths[.chats] = [.startingChat(id)]
    }

    /// The tab whose stack holds the starting chat, or nil once the person has left it.
    func holder(ofStarting id: OperationID) -> AppTab? {
        paths.first { $0.value.contains(.startingChat(id)) }?.key
    }

    /// True while the starting chat is the screen in front: its tab is picked, it is on top, and no sheet covers it.
    func isShowing(starting id: OperationID) -> Bool {
        path.last == .startingChat(id) && presented.isEmpty && panel == nil
    }

    /// The started chat takes the starting screen's place on its stack, and leaves every other stack with the screens
    /// pushed over it there (see `place(chat:on:)`). The caller turns animation off, so nothing slides. Returns false,
    /// and changes nothing, when the person has left the starting screen: the chat is not pushed on them again.
    @discardableResult
    func handOver(starting id: OperationID, to session: SessionID) -> Bool {
        guard let holder = holder(ofStarting: id) else { return false }
        for (other, stack) in paths where other != holder {
            if let index = stack.firstIndex(of: .chat(session)) { paths[other] = Array(stack[..<index]) }
        }
        var stack = paths[holder, default: []]
        guard let index = stack.firstIndex(of: .startingChat(id)) else { return false }
        stack[index] = .chat(session)
        paths[holder] = stack
        return true
    }

    /// A start that ended without a chat to show: its screen leaves. When it was the screen in front and `reopensNewChat`
    /// is set, New chat opens again, where the draft and the reason are. A person who already left is not interrupted.
    func leave(starting id: OperationID, reopensNewChat: Bool) {
        guard let holder = holder(ofStarting: id) else { return }
        let wasInFront = isShowing(starting: id)
        let stack = paths[holder, default: []]
        if let index = stack.firstIndex(of: .startingChat(id)) { paths[holder] = Array(stack[..<index]) }
        if wasInFront, reopensNewChat { present(.newChat) }
    }
}
