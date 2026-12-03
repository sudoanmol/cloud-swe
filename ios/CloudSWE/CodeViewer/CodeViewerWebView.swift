import SwiftUI
import WebKit
import os

/// What one web view shows. Each case holds the JSON the page reads, so a change is spotted by comparing strings.
enum CodeViewerContent: Equatable {
    case diff(payload: String, collapsed: String)
    case file(payload: String)
}

/// The web view that runs `@pierre/diffs` from the app's own files (`CodeViewer.bundle`, built by `ios/web`). It
/// loads nothing from the network: pages come from the `cloudswe-code:` scheme only, and every other navigation is
/// refused. The app sends data as JSON arguments, never as markup.
struct CodeViewerWebView: UIViewRepresentable {
    let content: CodeViewerContent
    let appearance: CodeViewerPayload.Appearance
    let onEvent: (CodeViewerEvent) -> Void

    func makeCoordinator() -> Coordinator { Coordinator() }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(CodeViewerSchemeHandler(), forURLScheme: CodeViewerSchemeHandler.scheme)
        configuration.userContentController.add(context.coordinator, name: "codeViewer")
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
        webView.navigationDelegate = context.coordinator
        #if DEBUG
        webView.isInspectable = true
        #endif
        context.coordinator.webView = webView
        context.coordinator.update(self)
        webView.load(URLRequest(url: CodeViewerSchemeHandler.page))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.update(self)
    }

    /// Runs before the page's own script, so a failure to load it reaches the app's log too.
    private static let reportErrors = WKUserScript(
        source: """
            const report = (message) => window.webkit.messageHandlers.codeViewer.postMessage({ type: 'error', message: String(message) });
            window.addEventListener('error', (event) => report(event.message || event.target?.src || 'load error'), true);
            window.addEventListener('unhandledrejection', (event) => report(event.reason?.stack ?? event.reason));
            """,
        injectionTime: .atDocumentStart,
        forMainFrameOnly: true
    )

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: "codeViewer")
    }

    final class Coordinator: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
        weak var webView: WKWebView?
        private var view: CodeViewerWebView?
        private var loaded = false
        // What the page has been sent, to send only what changed.
        private var sentAppearance: String?
        private var sentPayload: String?
        private var sentCollapsed: String?

        func update(_ view: CodeViewerWebView) {
            self.view = view
            send()
        }

        private func send() {
            guard loaded, let view else { return }
            do {
                let appearance = try CodeViewerPayload.appearance(view.appearance)
                if appearance != sentAppearance {
                    call("setAppearance(a)", ["a": appearance])
                    sentAppearance = appearance
                }
            } catch {
                Self.log.error("Appearance did not encode: \(error)")
            }
            switch view.content {
            case let .diff(payload, collapsed):
                if payload != sentPayload {
                    call("showDiff(p, c)", ["p": payload, "c": collapsed])
                } else if collapsed != sentCollapsed {
                    call("setCollapsed(c)", ["c": collapsed])
                }
                sentPayload = payload
                sentCollapsed = collapsed
            case let .file(payload):
                if payload != sentPayload { call("showFile(p)", ["p": payload]) }
                sentPayload = payload
                sentCollapsed = nil
            }
        }

        private func call(_ command: String, _ arguments: [String: String]) {
            webView?.callAsyncJavaScript("window.codeViewer.\(command)", arguments: arguments, in: nil, in: .page) { result in
                if case let .failure(error) = result { Self.log.error("Code viewer command failed: \(error)") }
            }
        }

        func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
            guard let event = CodeViewerEvent(message: message.body) else { return }
            Self.log.debug("Code viewer event: \(String(describing: event), privacy: .public)")
            switch event {
            case .loaded:
                loaded = true
                send()
            case let .error(text):
                Self.log.error("Code viewer page: \(text)")
            case .rendered, .toggle:
                break
            }
            view?.onEvent(event)
        }

        func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
            action.request.url == CodeViewerSchemeHandler.page ? .allow : .cancel
        }

        /// The page's process can be ended by the system when the app is in the background. Load it again and send
        /// everything afresh.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            loaded = false
            sentAppearance = nil
            sentPayload = nil
            sentCollapsed = nil
            webView.load(URLRequest(url: CodeViewerSchemeHandler.page))
        }

        private static let log = Logger(subsystem: "com.anmolhurkat.CloudSWE", category: "CodeViewer")
    }
}
