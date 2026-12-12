import CoreFoundation

/// Sizes only the Chats and Search screens use.
nonisolated enum ChatsMetrics {
    /// The long-press preview card: the screen less its two margins.
    static let previewWidth: CGFloat = 370
    /// The unread dot in the long-press menu.
    static let menuDot: CGFloat = 10
    /// Rows drawn, redacted, while a list loads.
    static let placeholderRows = 6
}
