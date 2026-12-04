import Foundation

extension ComposerModel {
    /// Starts editing a user message of the chat `store` shows: its text and images fill the composer, and the
    /// confirmation knows how many messages after it the rewind removes.
    func beginEditing(_ entry: EntryID, text: String, in store: ConversationStore) {
        guard let index = store.entries.firstIndex(where: { $0.id == entry }) else { return }
        let later = store.entries[(index + 1)...].count { if case .message = $0.body { true } else { false } }
        var images: [AttachmentID] = []
        if case .message(let message) = store.entries[index].body {
            images = message.content.compactMap { if case .image(let image) = $0 { image.attachmentId } else { nil } }
        }
        beginEditing(
            entry: entry, text: text, images: images, laterMessages: later, in: store.conversation.session)
    }
}
