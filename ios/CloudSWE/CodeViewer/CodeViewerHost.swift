import SwiftUI

/// The shared part of the two code views: follows the colour scheme and Dynamic Type, and keeps the web view
/// see-through until its first render so nothing flashes.
struct CodeViewerHost: View {
    let content: CodeViewerContent?
    var wrap = false
    let onEvent: (CodeViewerEvent) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The code's size at the user's text size; 13 points at the default size, the library's own.
    @ScaledMetric(relativeTo: .footnote) private var codeSize: CGFloat = 13
    @State private var rendered = false

    var body: some View {
        if let content {
            CodeViewerWebView(content: content, appearance: appearance) { event in
                if event == .rendered, !rendered {
                    withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { rendered = true }
                }
                onEvent(event)
            }
            .opacity(rendered ? 1 : 0)
        }
    }

    private var appearance: CodeViewerPayload.Appearance {
        .init(scheme: colorScheme == .dark ? "dark" : "light", fontScale: Double(codeSize / 13), wrap: wrap)
    }
}
