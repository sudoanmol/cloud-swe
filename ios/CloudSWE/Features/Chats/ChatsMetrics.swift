import CoreFoundation

/// Sizes the Chats and Search artboards use that the design system has no token for.
nonisolated enum ChatsMetrics {
    /// Above a section header that follows rows (04).
    static let sectionTop: CGFloat = 18
    /// Between the chips and the empty state (04f).
    static let emptyTop: CGFloat = 96
    /// The long-press preview card (04c): the screen less its 16pt margins.
    static let previewWidth: CGFloat = 370
    /// The unread dot in the long-press menu.
    static let menuDot: CGFloat = 10
    /// Rows drawn, redacted, while a list loads.
    static let placeholderRows = 6
}
