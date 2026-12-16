import SwiftUI
import UIKit

/// What one web view shows. Each case holds the JSON the page reads, encoded once by the screen, so a change is spotted
/// by comparing strings that share their storage.
enum CodeViewerContent: Equatable {
    case diff(payload: String, collapsed: Set<String>)
    case file(payload: String)
}

/// What a screen wants its page to show.
struct CodeViewerRequest {
    var content: CodeViewerContent?
    /// The language of a file still on its way, so the page loads its grammar during the read.
    var language: String?
    var appearance: CodeViewerPayload.Appearance?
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
    private var sentAppearance: CodeViewerPayload.Appearance?
    private var sentPayload: String?
    private var sentCollapsed: Set<String>?
    private var sentLanguage: String?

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
        sentAppearance = nil
        sentPayload = nil
        sentCollapsed = nil
        sentLanguage = nil
    }

    /// Empties the page for the next screen. The page keeps its appearance, so the next screen sends it only if it
    /// differs.
    mutating func clear() {
        wanted = CodeViewerRequest()
        if isLoaded, sentPayload != nil { call("clear()", [:]) }
        sentPayload = nil
        sentCollapsed = nil
        sentLanguage = nil
    }

    private mutating func send() {
        guard isLoaded else { return }
        if let appearance = wanted.appearance, appearance != sentAppearance {
            call("setAppearance(a)", ["a": appearance.object])
            sentAppearance = appearance
        }
        switch wanted.content {
        case nil:
            if sentPayload == nil, let language = wanted.language, language != sentLanguage {
                call("prepare(l)", ["l": language])
                sentLanguage = language
            }
        case let .diff(payload, collapsed):
            if payload != sentPayload {
                shown += 1
                call("showDiff(p, c, n)", ["p": payload, "c": collapsed.sorted(), "n": shown])
            } else if collapsed != sentCollapsed {
                call("setCollapsed(c)", ["c": collapsed.sorted()])
            }
            sentPayload = payload
            sentCollapsed = collapsed
        case let .file(payload):
            if payload != sentPayload {
                shown += 1
                call("showFile(p, n)", ["p": payload, "n": shown])
            }
            sentPayload = payload
            sentCollapsed = nil
        }
    }
}

/// The web view that runs `@pierre/diffs` from the app's own files (`CodeViewer.bundle`, built by `ios/web`), on the
/// page `CodeViewerPool` keeps loaded.
struct CodeViewerWebView: UIViewRepresentable {
    let request: CodeViewerRequest
    let onEvent: (CodeViewerEvent) -> Void

    func makeUIView(context: Context) -> CodeViewerHolder {
        let holder = CodeViewerHolder()
        updateUIView(holder, context: context)
        return holder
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

    init() {
        super.init(frame: .zero)
        backgroundColor = .clear
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { nil }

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
