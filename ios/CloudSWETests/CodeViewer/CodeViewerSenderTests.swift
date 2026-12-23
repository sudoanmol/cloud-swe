import Foundation
import Testing

@testable import CloudSWE

/// The rule that keeps the code viewer cheap: a page hears only what changed. A fold of a 2 MB diff sends the folded
/// paths, never the diff again, and nothing the sender does encodes a payload.
struct CodeViewerSenderTests {
    /// The page's commands, by name, in the order sent.
    private final class Page {
        var commands: [String] = []
        var arguments: [[String: Any]] = []

        lazy var sender = CodeViewerSender { [unowned self] command, arguments in
            commands.append(String(command.prefix(while: { $0 != "(" })))
            self.arguments.append(arguments)
        }
    }

    private let page = Page()
    private let light = CodeViewerAppearance(scheme: "light", fontScale: 1, wrap: false)
    private let dark = CodeViewerAppearance(scheme: "dark", fontScale: 1, wrap: false)
    private let diff = String(repeating: "{\"files\":[]}", count: 1_000)

    private func request(
        _ content: CodeViewerContent?, path: String? = nil, appearance: CodeViewerAppearance? = nil
    ) -> CodeViewerRequest {
        CodeViewerRequest(content: content, path: path, appearance: appearance ?? light)
    }

    @Test func sendsNothingUntilThePageRunsThenEverythingOnce() {
        page.sender.show(request(.diff(payload: diff, collapsed: ["b.ts", "a.ts"])))
        #expect(page.commands.isEmpty)

        page.sender.pageLoaded()
        page.sender.show(request(.diff(payload: diff, collapsed: ["b.ts", "a.ts"])))

        #expect(page.commands == ["setAppearance", "showDiff"])
        #expect(page.arguments[1]["c"] as? [String] == ["a.ts", "b.ts"])
        #expect(page.arguments[1]["n"] as? Int == page.sender.shown)
    }

    @Test func aFoldSendsTheFoldedPathsAndNotTheDiff() {
        page.sender.pageLoaded()
        page.sender.show(request(.diff(payload: diff, collapsed: [])))
        let shown = page.sender.shown

        page.sender.show(request(.diff(payload: diff, collapsed: ["a.ts"])))
        page.sender.show(request(.diff(payload: diff, collapsed: [])))

        #expect(page.commands == ["setAppearance", "showDiff", "setCollapsed", "setCollapsed"])
        #expect(page.sender.shown == shown)
    }

    @Test func aNewTextSizeOrSchemeSendsOnlyTheAppearance() {
        page.sender.pageLoaded()
        page.sender.show(request(.file(payload: diff)))

        page.sender.show(request(.file(payload: diff), appearance: dark))
        page.sender.show(request(.file(payload: diff), appearance: dark))

        #expect(page.commands == ["setAppearance", "showFile", "setAppearance"])
    }

    @Test func newContentIsShownUnderANewNumber() {
        page.sender.pageLoaded()
        page.sender.show(request(.file(payload: "{\"text\":\"a\"}")))
        let first = page.sender.shown

        page.sender.show(request(.file(payload: "{\"text\":\"b\"}")))

        #expect(page.commands == ["setAppearance", "showFile", "showFile"])
        #expect(page.sender.shown == first + 1)
    }

    @Test func thePathGoesAheadOfTheTextOnce() {
        page.sender.pageLoaded()

        page.sender.show(request(nil, path: "a.ts"))
        page.sender.show(request(nil, path: "a.ts"))
        page.sender.show(request(.file(payload: diff), path: "a.ts"))
        page.sender.show(request(.file(payload: diff), path: "a.swift"))

        #expect(page.commands == ["setAppearance", "prepare", "showFile"])
    }

    /// The pool empties a page when its screen goes; the next screen shows its content afresh, even the same content.
    @Test func aClearedPageShowsTheSameContentAgain() {
        page.sender.clear()
        #expect(page.commands.isEmpty)

        page.sender.pageLoaded()
        page.sender.show(request(.file(payload: diff)))
        page.sender.clear()
        page.sender.clear()
        page.sender.show(request(.file(payload: diff)))

        #expect(page.commands == ["setAppearance", "showFile", "clear", "showFile"])
    }

    @Test func aPageWhoseProcessEndedHearsEverythingAgain() {
        page.sender.pageLoaded()
        page.sender.show(request(.diff(payload: diff, collapsed: ["a.ts"])))

        page.sender.pageLost()
        page.sender.show(request(.diff(payload: diff, collapsed: ["a.ts"])))
        #expect(page.commands == ["setAppearance", "showDiff"])

        page.sender.pageLoaded()
        #expect(page.commands == ["setAppearance", "showDiff", "setAppearance", "showDiff"])
    }

    @Test func sendingEncodesNothing() async {
        let encoded = await payloadsEncoded {
            page.sender.pageLoaded()
            page.sender.show(request(.diff(payload: diff, collapsed: [])))
            page.sender.show(request(.diff(payload: diff, collapsed: ["a.ts"]), appearance: dark))
            page.sender.clear()
        }
        #expect(encoded == 0)
    }
}

/// One page stays loaded for good; a second viewer at the same time gets its own, which goes with it.
struct CodeViewerPoolTests {
    @Test func keepsOnePageAndClosesTheExtraOne() {
        let pool = CodeViewerPool()
        weak var extra: CodeViewerPage?
        let kept: CodeViewerPage
        do {
            let first = pool.take()
            let second = pool.take()
            #expect(first !== second)
            extra = second
            pool.giveBack(first)
            pool.giveBack(second)
            kept = first
        }

        #expect(extra == nil, "a closed page must not be kept alive by its web view")
        #expect(pool.take() === kept)
    }

    /// Going back to a list asks for the page again before the viewer that left has given it back. That made a new
    /// page and closed the loaded one, so every file after the first started a web view.
    @Test func aPrepareWhileThePageIsLentMakesNoOtherAndTheLentOneComesBack() {
        let pool = CodeViewerPool()
        let lent = pool.take()
        pool.prepare()
        pool.giveBack(lent)
        #expect(pool.take() === lent)
    }

    /// The first test gives the kept page back first. The other order: the extra one leaves while the kept one is
    /// still lent, which must neither free the kept page for a second viewer nor replace it.
    @Test func theExtraPageGivenBackFirstStillLeavesTheKeptOne() {
        let pool = CodeViewerPool()
        let kept = pool.take()
        let extra = pool.take()
        pool.giveBack(extra)
        #expect(pool.take() !== kept, "the kept page is still lent")
        pool.giveBack(kept)
        #expect(pool.take() === kept)
    }
}
