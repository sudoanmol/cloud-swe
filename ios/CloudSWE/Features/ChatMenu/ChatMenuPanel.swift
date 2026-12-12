import SwiftUI

/// The menu drawn as its own floating panel, for the gallery: a system `Menu` can't be opened from code, so the rows
/// are shown on their own over a plain background. Same actions and model as `ChatMenu`.
struct ChatMenuPanel: View {
    @Environment(Navigator.self) private var navigator
    @Environment(\.dynamicTypeSize) private var dynamicTypeSize
    let model: ChatMenuModel
    let session: Session
    let showsStop: Bool
    let stop: () -> Void

    var body: some View {
        VStack(spacing: 0) {
            if showsStop {
                DSMenuRow(
                    "Stop the run", systemImage: "stop.fill", layout: .trailingIcon, isDestructive: true, action: stop)
            }
            DSMenuRow("Rename", systemImage: "pencil", layout: .trailingIcon) { model.beginRename(session) }
            DSMenuRow("Compact context", systemImage: "rectangle.compress.vertical", layout: .trailingIcon) {
                Task { await model.compact(session) }
            }
            if session.archivedAt == nil {
                DSMenuRow("Archive", systemImage: "archivebox", layout: .trailingIcon) {
                    Task {
                        if await model.archive(session) { navigator.back() }
                    }
                }
            } else {
                DSMenuRow("Unarchive", systemImage: "square.and.arrow.up", layout: .trailingIcon) {
                    Task { await model.unarchive(session) }
                }
            }
        }
        .padding(DSSpacing.xs)
        .frame(
            width: dynamicTypeSize.isAccessibilitySize
                ? ChatMenuMetrics.panelAccessibleWidth : ChatMenuMetrics.panelWidth)
        .background(
            DSColor.surfaceElevated, in: RoundedRectangle(cornerRadius: DSRadius.menu, style: .continuous)
        )
        .overlay {
            RoundedRectangle(cornerRadius: DSRadius.menu, style: .continuous)
                .strokeBorder(DSColor.glassBorder, lineWidth: DSSize.hairline)
        }
        .shadow(color: DSColor.shadow, radius: ChatMenuMetrics.panelShadowRadius, y: ChatMenuMetrics.panelShadowY)
    }
}

/// The board's measurements for the menu panel (15, 15b).
nonisolated enum ChatMenuMetrics {
    /// The floating panel's width, and where it sits from the screen's top and trailing edges. The panel widens at
    /// accessibility text sizes so a label stops hyphenating mid-word.
    static let panelWidth: CGFloat = 248
    static let panelAccessibleWidth: CGFloat = 340
    static let panelTop: CGFloat = 112
    static let panelTrailing: CGFloat = 12

    static let panelShadowRadius: CGFloat = 20
    static let panelShadowY: CGFloat = 16
}
