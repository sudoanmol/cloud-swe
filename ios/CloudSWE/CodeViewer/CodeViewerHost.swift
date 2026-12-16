import SwiftUI

/// The shared part of the two code views: follows the colour scheme and Dynamic Type, and keeps the web view
/// see-through until its first render so nothing flashes. It takes its page as soon as it appears, before the content
/// has arrived, so a page that still loads does so during the screen's read.
struct CodeViewerHost: View {
    let content: CodeViewerContent?
    /// The language of content still on its way.
    var language: String?
    var wrap = false
    let onEvent: (CodeViewerEvent) -> Void

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The code's size at the user's text size; 13 points at the default size, the library's own.
    @ScaledMetric(relativeTo: .footnote) private var codeSize: CGFloat = 13
    @State private var rendered = false

    var body: some View {
        CodeViewerWebView(request: CodeViewerRequest(content: content, language: language, appearance: appearance)) {
            event in
            if case .rendered = event, !rendered {
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { rendered = true }
            }
            onEvent(event)
        }
        .opacity(rendered ? 1 : 0)
    }

    private var appearance: CodeViewerPayload.Appearance {
        .init(scheme: colorScheme == .dark ? "dark" : "light", fontScale: Double(codeSize / 13), wrap: wrap)
    }
}
