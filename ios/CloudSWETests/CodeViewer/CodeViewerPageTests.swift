import Testing
import UIKit
import WebKit

@testable import CloudSWE

/// The code viewer's real page, in a window: WebKit draws nothing outside one.
@Suite(.timeLimit(.minutes(1)))
struct CodeViewerPageTests {
    private let window: UIWindow = {
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: UIScreen.main.bounds)
        window.isHidden = false
        return window
    }()

    private func show(_ content: CodeViewerContent) async -> CodeViewerPage {
        let page = CodeViewerPage(number: 0)
        page.webView.frame = window.bounds
        window.addSubview(page.webView)
        await withCheckedContinuation { drawn in
            page.onEvent = {
                guard case .rendered = $0 else { return }
                page.onEvent = nil
                drawn.resume()
            }
            page.show(CodeViewerRequest(content: content))
        }
        return page
    }

    /// Runs script with `all(selector)`, which looks inside the library's shadow roots too.
    private func ask<Answer>(_ page: CodeViewerPage, _ script: String, as type: Answer.Type = Answer.self) async throws -> Answer {
        let all = """
            const roots = (node) => [node, ...[...node.querySelectorAll('*')].flatMap((e) => e.shadowRoot ? roots(e.shadowRoot) : [])];
            const all = (selector) => roots(document).flatMap((root) => [...root.querySelectorAll(selector)]);
            """
        let answer = try await page.webView.callAsyncJavaScript(all + script, contentWorld: .page)
        return try #require(answer as? Answer)
    }

    @Test func aFilesLastNewlineIsNoLine() async throws {
        let payload = try await CodeViewerPayload.file(path: "a.txt", text: "one\ntwo\n", highlight: nil)
        let page = await show(.file(payload: payload))
        #expect(try await ask(page, "return all('[data-line]').length") == 2)
    }

    @Test func aPatchThatCannotBeReadShowsItsHeaderAndTheOtherFilesStillShow() async throws {
        let broken = CodeDiffFile(path: "broken.ts", added: 1, removed: 0, patch: "@@ not a patch")
        let good = CodeDiffFile(path: "proxy.ts", added: 9, removed: 2, patch: Sample.proxyPatch)
        let payload = try await CodeViewerPayload.diff([broken, good])
        let page = await show(.diff(payload: payload, collapsed: []))
        let text: String = try await ask(page, "return roots(document).map((root) => root.textContent).join(' ')")
        #expect(text.contains("broken.ts") && text.contains("proxy.ts"))
        #expect(!text.contains("not a patch"))
        #expect(text.contains("retryOn"))
    }

    @Test func nothingLeavesThePageAndNothingIsKept() async throws {
        let payload = try await CodeViewerPayload.file(path: "a.txt", text: "https://example.com", highlight: nil)
        let page = await show(.file(payload: payload))
        #expect(!page.webView.configuration.websiteDataStore.isPersistent)
        let blocked = try await ask(page, """
            const link = document.body.appendChild(document.createElement('a'));
            link.href = 'style.css';
            const click = new MouseEvent('click', { bubbles: true, cancelable: true, composed: true });
            const refused = !link.dispatchEvent(click);
            const read = await fetch('style.css').then(() => false, () => true);
            return refused && read;
            """, as: Bool.self)
        #expect(blocked, "a link does nothing and the policy refuses a read")
        let path: String = try await ask(page, """
            location.href = 'style.css';
            await new Promise((done) => setTimeout(done, 1000));
            return location.pathname;
            """)
        #expect(path == CodeViewerSchemeHandler.page.path(), "going elsewhere is refused")
    }

    /// SwiftUI drops a popped screen seconds later: a page given back only then was still out when the next file opened.
    @Test func aPageComesBackWhenItsScreenLeavesTheWindow() async throws {
        // Another test's screen may have the shared page for a moment, and a second one is made meanwhile.
        for _ in 0..<100 {
            let (first, second) = (CodeViewerHolder(), CodeViewerHolder())
            window.addSubview(first)
            let page = try #require(first.subviews.first)
            first.removeFromSuperview()
            window.addSubview(second)
            defer { second.removeFromSuperview() }
            if second.subviews.first === page { return }
            try await Task.sleep(for: .milliseconds(100))
        }
        Issue.record("The second screen never got the first one's page")
    }
}
