import SwiftUI
import WebKit

/// What the player's page says about the stream.
nonisolated enum DevicePlayerEvent: Hashable, Sendable {
    /// A frame is showing, at this size in the device's pixels. Sent again when the device rotates.
    case playing(width: Int, height: Int)
    /// The stream was refused or lost, or showed nothing.
    case ended

    /// Reads a message the page posted. Anything else is ignored.
    init?(message: Any) {
        guard let body = message as? [String: Any], let state = body["state"] as? String else { return nil }
        switch state {
        case "playing":
            guard let width = body["width"] as? Int, let height = body["height"] as? Int, width > 0, height > 0 else {
                return nil
            }
            self = .playing(width: width, height: height)
        case "ended":
            self = .ended
        default:
            return nil
        }
    }
}

/// Plays a device's screen stream in a web view of its own, which keeps nothing on disk and goes nowhere but the
/// stream. A new stream is a new view: give it an `id` that changes when the stream should start over.
struct DevicePlayerView: UIViewRepresentable {
    let url: URL
    let onEvent: (DevicePlayerEvent) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(url: url)
    }

    func makeUIView(context: Context) -> WKWebView {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.allowsInlineMediaPlayback = true
        // The video is muted and starts by itself: the person opened the sheet to watch it.
        configuration.mediaTypesRequiringUserActionForPlayback = []
        configuration.dataDetectorTypes = []
        configuration.userContentController.add(
            DevicePlayerRelay(coordinator: context.coordinator), name: DevicePlayerPage.handler)

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.underPageBackgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.isScrollEnabled = false
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        webView.allowsLinkPreview = false
        webView.isUserInteractionEnabled = false
        webView.navigationDelegate = context.coordinator
        context.coordinator.onEvent = onEvent
        webView.loadHTMLString(DevicePlayerPage.html, baseURL: nil)
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        context.coordinator.onEvent = onEvent
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        coordinator.onEvent = nil
        webView.configuration.userContentController.removeScriptMessageHandler(forName: DevicePlayerPage.handler)
        webView.callAsyncJavaScript("window.devicePlayer.stop()", arguments: [:], in: nil, in: .page)
    }

    final class Coordinator: NSObject, WKNavigationDelegate {
        var onEvent: ((DevicePlayerEvent) -> Void)?
        private let url: URL
        private var didLoad = false

        init(url: URL) {
            self.url = url
        }

        func receive(_ message: Any) {
            guard let event = DevicePlayerEvent(message: message) else { return }
            onEvent?(event)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation?) {
            webView.callAsyncJavaScript(
                "window.devicePlayer.play(url)", arguments: ["url": url.absoluteString], in: nil, in: .page
            ) { [weak self] result in
                if case .failure = result { self?.onEvent?(.ended) }
            }
        }

        /// The page itself loads once; nothing it does may take the web view anywhere else.
        func webView(
            _ webView: WKWebView, decidePolicyFor action: WKNavigationAction
        ) async -> WKNavigationActionPolicy {
            guard !didLoad else { return .cancel }
            didLoad = true
            return .allow
        }

        /// The web view's process ended, which takes the stream with it.
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
            onEvent?(.ended)
        }
    }
}

/// Holds the coordinator weakly: the web view's content controller keeps its message handlers alive.
private final class DevicePlayerRelay: NSObject, WKScriptMessageHandler {
    weak var coordinator: DevicePlayerView.Coordinator?

    init(coordinator: DevicePlayerView.Coordinator) {
        self.coordinator = coordinator
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        coordinator?.receive(message.body)
    }
}
