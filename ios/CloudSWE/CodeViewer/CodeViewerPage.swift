import WebKit
import os

/// Keeps one code viewer page loaded for the life of the app, so a screen that shows code finds the page ready and only
/// sends its content. Creating a web view starts a process and parses the page's script, which took seconds on a busy
/// phone, so it happens once, ahead of need: `prepare()` runs when a screen that may show code appears.
///
/// The page is lent to the viewer on screen and comes back when that viewer leaves its window. It is never closed and
/// never replaced: a `prepare()` while it is lent makes nothing, since it comes back loaded. A second viewer on
/// screen at the same time (a step's sheet over a pushed file) gets a page of its own, which goes when it does.
final class CodeViewerPool {
    static let shared = CodeViewerPool()

    private enum Slot {
        case empty
        case available(CodeViewerPage)
        case lent(CodeViewerPage)
    }

    private var slot: Slot = .empty
    private var made = 0

    /// Starts the page loading, if it isn't already. `language` is a file's grammar, which it then loads too.
    func prepare(language: String? = nil) {
        let page: CodeViewerPage
        switch slot {
        case .lent:
            return
        case .available(let kept):
            page = kept
            page.loadIfNeeded()
        case .empty:
            page = make(attachment: .parked(needsReload: false))
            slot = .available(page)
        }
        if let language { page.show(CodeViewerRequest(language: language)) }
    }

    func take() -> CodeViewerPage {
        switch slot {
        case .lent:
            return make(attachment: .attached)
        case .available(let kept):
            slot = .lent(kept)
            kept.attach()
            return kept
        case .empty:
            let page = make(attachment: .attached)
            slot = .lent(page)
            return page
        }
    }

    /// Takes a page back from a viewer that left: the kept one is emptied for the next viewer, another is closed.
    func giveBack(_ page: CodeViewerPage) {
        page.onEvent = nil
        guard case .lent(let kept) = slot, page === kept else {
            page.close()
            return
        }
        page.park()
        slot = .available(kept)
    }

    private func make(attachment: CodeViewerPage.Attachment) -> CodeViewerPage {
        made += 1
        return CodeViewerPage(number: made, attachment: attachment)
    }
}

/// One web view running the code viewer's page. It loads nothing from the network: pages come from the `cloudswe-code:`
/// scheme only, every other navigation is refused, and its store keeps nothing on disk. The app sends data as JSON
/// arguments, never as markup.
final class CodeViewerPage: NSObject, WKNavigationDelegate {
    enum Attachment {
        case attached
        case parked(needsReload: Bool)
        case closed
    }

    let webView: WKWebView
    /// The screen showing the page; nil while the pool keeps it.
    var onEvent: ((CodeViewerEvent) -> Void)?

    private var sender: CodeViewerSender
    /// Numbers the pages in the log, to tell two apart.
    private let number: Int
    private var attachment: Attachment

    init(number: Int, attachment: Attachment = .attached) {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(CodeViewerSchemeHandler(), forURLScheme: CodeViewerSchemeHandler.scheme)
        configuration.userContentController.addUserScript(Self.reportErrors)
        configuration.dataDetectorTypes = []

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        // The page scrolls its own list, which keeps the library's virtual window in step with the scroll.
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsLinkPreview = false
        #if DEBUG
        webView.isInspectable = true
        #endif
        self.webView = webView
        self.number = number
        self.attachment = attachment
        sender = CodeViewerSender { [weak webView] command, arguments in
            webView?.callAsyncJavaScript("window.codeViewer.\(command)", arguments: arguments, in: nil, in: .page) {
                if case let .failure(error) = $0 { CodeViewerLog.log.error("Code viewer command failed: \(error)") }
            }
        }
        super.init()
        webView.configuration.userContentController.add(MessageRelay(page: self), name: "codeViewer")
        webView.navigationDelegate = self
        CodeViewerLog.log.debug("page \(number) created")
        load()
    }

    func show(_ request: CodeViewerRequest) {
        sender.show(request)
    }

    func attach() {
        let shouldReload = if case .parked(let needsReload) = attachment { needsReload } else { false }
        attachment = .attached
        if shouldReload { load() }
    }

    func park() {
        sender.clear()
        if case .closed = attachment { return }
        attachment = .parked(needsReload: false)
    }

    func loadIfNeeded() {
        guard case .parked(needsReload: true) = attachment else { return }
        attachment = .parked(needsReload: false)
        load()
    }

    /// The page is going for good: its handler goes with it, and it loads nothing more.
    func close() {
        attachment = .closed
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "codeViewer")
        webView.navigationDelegate = nil
        webView.stopLoading()
    }

    private func load() {
        webView.load(URLRequest(url: CodeViewerSchemeHandler.page))
    }

    fileprivate func receive(_ body: Any) {
        guard let event = CodeViewerEvent(message: body) else { return }
        switch event {
        case .loaded:
            CodeViewerLog.log.debug("page \(self.number) mark loaded")
            sender.pageLoaded()
        case let .rendered(seq):
            CodeViewerLog.log.debug("page \(self.number) mark rendered \(seq)")
            guard seq == sender.shown else { return }
            onEvent?(event)
        case let .mark(name, at):
            CodeViewerLog.log.debug("page \(self.number) mark \(name, privacy: .public) at \(at) ms")
        case let .error(text):
            CodeViewerLog.log.error("Code viewer page: \(text)")
        case .toggle:
            onEvent?(event)
        }
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        action.request.url == CodeViewerSchemeHandler.page ? .allow : .cancel
    }

    /// The page's process can be ended by the system while the app is in the background. A page a screen shows loads
    /// again at once and hears everything afresh; a kept page waits until a screen takes it.
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        sender.pageLost()
        switch attachment {
        case .attached:
            load()
        case .parked:
            attachment = .parked(needsReload: true)
        case .closed:
            break
        }
    }

    /// Runs before the page's own script, so a failure to load it reaches the app's log too.
    private static let reportErrors = WKUserScript(
        source: """
            const report = (message) => window.webkit.messageHandlers.codeViewer.postMessage({ type: 'error', message: String(message) });
            window.addEventListener('error', (event) => report(event.message || event.target?.src || 'load error'), true);
            window.addEventListener('unhandledrejection', (event) => report(event.reason?.stack ?? event.reason));
            window.webkit.messageHandlers.codeViewer.postMessage({ type: 'mark', name: 'document', at: Math.round(performance.now()) });
            """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
    )
}

/// The page's message handler. `WKUserContentController` holds its handlers strongly, so this holds the page weakly,
/// or the page and its web view would keep each other alive.
private final class MessageRelay: NSObject, WKScriptMessageHandler {
    weak var page: CodeViewerPage?

    init(page: CodeViewerPage) {
        self.page = page
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        page?.receive(message.body)
    }
}

/// The code viewer's log. Its `mark` lines time an open, from the web view's creation and the read to the first draw:
/// `log stream --level debug --predicate 'category == "CodeViewer"'`.
nonisolated enum CodeViewerLog {
    static let log = Logger(subsystem: "com.anmolhurkat.CloudSWE", category: "CodeViewer")

    static func mark(_ name: String) {
        log.debug("app mark \(name, privacy: .public)")
    }
}
