import Foundation
import WebKit

/// Serves the code viewer's page from the app: `cloudswe-code://app/<path>` reads `CodeViewer.bundle/<path>`, and
/// `cloudswe-code://app/fonts/<file>` reads one of the app's bundled fonts (`DesignSystem.bundledFontFiles`) from its
/// resources. Nothing else. Files are read off the main thread and mapped rather than copied: the fonts alone are
/// megabytes.
final class CodeViewerSchemeHandler: NSObject, WKURLSchemeHandler {
    nonisolated static let scheme = "cloudswe-code"
    nonisolated static let page = URL(string: "\(scheme)://app/index.html")!

    /// Tasks started and not yet stopped. WebKit raises an exception when a stopped task is answered.
    private var running: Set<ObjectIdentifier> = []

    func webView(_ webView: WKWebView, start task: any WKURLSchemeTask) {
        let id = ObjectIdentifier(task)
        running.insert(id)
        let url = task.request.url
        Task {
            let found = await Self.read(url.flatMap { Self.file(for: $0) })
            guard running.remove(id) != nil else { return }
            guard let url, let found else {
                task.didFailWithError(URLError(.fileDoesNotExist))
                return
            }
            let (file, data) = found
            let headers = ["Content-Type": Self.mimeType(for: file.pathExtension), "Content-Length": String(data.count)]
            task.didReceive(HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: headers)!)
            task.didReceive(data)
            task.didFinish()
        }
    }

    func webView(_ webView: WKWebView, stop task: any WKURLSchemeTask) {
        running.remove(ObjectIdentifier(task))
    }

    @concurrent private static func read(_ file: URL?) async -> (URL, Data)? {
        guard let file, let data = try? Data(contentsOf: file, options: .alwaysMapped) else { return nil }
        return (file, data)
    }

    /// The file a URL names, or nil when it names anything outside the bundle or the fonts.
    nonisolated static func file(for url: URL, in bundle: Bundle = .main) -> URL? {
        guard url.scheme == scheme, url.host() == "app" else { return nil }
        let parts = url.path(percentEncoded: false).split(separator: "/").map(String.init)
        guard !parts.isEmpty, !parts.contains(where: { $0 == ".." || $0 == "." }) else { return nil }
        if parts.count == 2, parts[0] == "fonts" {
            guard let font = DesignSystem.bundledFontFiles.first(where: { "\($0.name).\($0.ext)" == parts[1] }) else {
                return nil
            }
            return bundle.url(forResource: font.name, withExtension: font.ext)
        }
        guard let root = bundle.url(forResource: "CodeViewer", withExtension: "bundle") else { return nil }
        return parts.reduce(root) { $0.appending(path: $1) }
    }

    nonisolated static func mimeType(for pathExtension: String) -> String {
        switch pathExtension {
        case "html": "text/html; charset=utf-8"
        case "js": "text/javascript; charset=utf-8"
        case "css": "text/css; charset=utf-8"
        case "json": "application/json"
        case "ttf": "font/ttf"
        case "otf": "font/otf"
        default: "application/octet-stream"
        }
    }
}
