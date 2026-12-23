import SwiftUI
import UIKit

/// What a page shows. Each case holds the JSON the page reads (`CodeViewerPayload`), encoded once by the screen, so a
/// change is spotted by comparing strings that share their storage.
enum CodeViewerContent: Equatable {
    /// Changed files, each under its header. `collapsed` holds the paths of the folded ones.
    case diff(payload: String, collapsed: Set<String>)
    /// One file with line numbers.
    case file(payload: String)
}

/// Code in `@pierre/diffs`' own look, following the colour scheme and Dynamic Type. It takes its page as soon as it
/// appears, before the content has arrived, so a page that still loads does so during the screen's read, and stays
/// see-through until its first draw so nothing flashes.
struct CodeViewer: View {
    /// Nil until it is read and encoded.
    let content: CodeViewerContent?
    /// The file still on its way, so the page loads its language's grammar during the read.
    var path: String?
    /// What VoiceOver says of the spinner that shows until the first draw, which for a large file is seconds after the
    /// read is done. Nil shows no spinner.
    var loadingLabel: String?
    /// Folds long lines instead of scrolling them sideways.
    var wrap = false
    /// The person tapped the chevron before a file's name.
    var onToggle: (String) -> Void = { _ in }

    @Environment(\.colorScheme) private var colorScheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    /// The code's size at the user's text size; 13 points at the default size, the library's own.
    @ScaledMetric(relativeTo: .footnote) private var codeSize: CGFloat = 13
    @State private var rendered = false

    var body: some View {
        let look = CodeViewerAppearance(
            scheme: colorScheme == .dark ? "dark" : "light", fontScale: Double(codeSize / 13), wrap: wrap)
        CodeViewerWebView(request: CodeViewerRequest(content: content, path: path, appearance: look)) { event in
            switch event {
            case .rendered:
                guard !rendered else { return }
                withAnimation(reduceMotion ? nil : .easeOut(duration: 0.2)) { rendered = true }
            case .toggle(let path): onToggle(path)
            case .loaded, .mark, .error: break
            }
        }
        .opacity(rendered ? 1 : 0)
        .overlay {
            if !rendered, let loadingLabel {
                ProgressView()
                    .accessibilityLabel(loadingLabel)
                    // Gone at once, while the code fades in.
                    .transition(.identity)
            }
        }
    }
}

/// Sent as a plain object, not JSON: it is small and changes on its own.
struct CodeViewerAppearance: Equatable {
    let scheme: String
    let fontScale: Double
    let wrap: Bool
}

/// What a screen wants its page to show.
struct CodeViewerRequest {
    var content: CodeViewerContent?
    var path: String?
    var appearance: CodeViewerAppearance?
}

/// Sends a page only what changed since it last heard: a fold sends the folded paths, a new text size or colour scheme
/// sends the appearance, and the payload, which can be megabytes, goes only when it is new. Nothing is sent before the
/// page's script runs; it then gets everything wanted so far.
struct CodeViewerSender {
    /// Runs `window.codeViewer.<command>` with its arguments.
    let call: (String, [String: Any]) -> Void

    private(set) var isLoaded = false
    /// The number of the content shown last. A `rendered` with any other number is an earlier content's first draw.
    private(set) var shown = 0
    private var wanted = CodeViewerRequest()
    private var sent = CodeViewerRequest()

    init(call: @escaping (String, [String: Any]) -> Void) {
        self.call = call
    }

    mutating func show(_ request: CodeViewerRequest) {
        wanted = request
        send()
    }

    mutating func pageLoaded() {
        isLoaded = true
        send()
    }

    /// The page's process ended. It loads again and then hears everything afresh.
    mutating func pageLost() {
        isLoaded = false
        sent = CodeViewerRequest()
    }

    /// Empties the page for the next screen. The page keeps its appearance, so the next screen sends it only if it
    /// differs.
    mutating func clear() {
        wanted = CodeViewerRequest()
        if sent.content != nil { call("clear()", [:]) }
        sent = CodeViewerRequest(appearance: sent.appearance)
    }

    private mutating func send() {
        guard isLoaded else { return }
        if let look = wanted.appearance, look != sent.appearance {
            call("setAppearance(a)", ["a": ["scheme": look.scheme, "fontScale": look.fontScale, "wrap": look.wrap]])
            sent.appearance = look
        }
        guard let content = wanted.content else {
            if sent.content == nil, let path = wanted.path, path != sent.path {
                call("prepare(p)", ["p": path])
                sent.path = path
            }
            return
        }
        guard content != sent.content else { return }
        switch content {
        case .diff(let payload, let collapsed):
            if case .diff(payload, _) = sent.content {
                call("setCollapsed(c)", ["c": collapsed.sorted()])
            } else {
                shown += 1
                call("showDiff(p, c, n)", ["p": payload, "c": collapsed.sorted(), "n": shown])
            }
        case .file(let payload):
            shown += 1
            call("showFile(p, n)", ["p": payload, "n": shown])
        }
        sent.content = content
    }
}

private struct CodeViewerWebView: UIViewRepresentable {
    let request: CodeViewerRequest
    let onEvent: (CodeViewerEvent) -> Void

    func makeUIView(context: Context) -> CodeViewerHolder {
        CodeViewerHolder()
    }

    func updateUIView(_ holder: CodeViewerHolder, context: Context) {
        holder.show(request, onEvent: onEvent)
    }

    static func dismantleUIView(_ holder: CodeViewerHolder, coordinator: ()) {
        holder.release()
    }
}

/// Where a page's web view sits while one screen shows it. It has the pool's page only while it is in a window: it
/// takes the page on entering one and gives it back on leaving, which happens as soon as its screen is popped or
/// covered by a pushed one. SwiftUI tears a popped screen down seconds later, and a page given back only then was
/// still out when the next file opened, so each file started a new web view.
final class CodeViewerHolder: UIView {
    private var page: CodeViewerPage?
    private var request = CodeViewerRequest()
    private var onEvent: ((CodeViewerEvent) -> Void)?

    func show(_ request: CodeViewerRequest, onEvent: @escaping (CodeViewerEvent) -> Void) {
        self.request = request
        self.onEvent = onEvent
        page?.onEvent = onEvent
        page?.show(request)
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        if window == nil {
            release()
        } else if page == nil {
            let page = CodeViewerPool.shared.take()
            self.page = page
            page.webView.frame = bounds
            page.webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
            addSubview(page.webView)
            page.onEvent = onEvent
            page.show(request)
        }
    }

    func release() {
        guard let page else { return }
        self.page = nil
        page.webView.removeFromSuperview()
        CodeViewerPool.shared.giveBack(page)
    }
}
