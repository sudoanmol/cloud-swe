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

        func sender() -> CodeViewerSender {
            CodeViewerSender { [self] command, arguments in
                commands.append(String(command.prefix(while: { $0 != "(" })))
                self.arguments.append(arguments)
            }
        }
    }

    private let light = CodeViewerPayload.Appearance(scheme: "light", fontScale: 1, wrap: false)
    private let dark = CodeViewerPayload.Appearance(scheme: "dark", fontScale: 1, wrap: false)
    private let diff = String(repeating: "{\"files\":[]}", count: 1_000)

    private func request(
        _ content: CodeViewerContent?, language: String? = nil, appearance: CodeViewerPayload.Appearance? = nil
    ) -> CodeViewerRequest {
        CodeViewerRequest(content: content, language: language, appearance: appearance ?? light)
    }

    @Test func sendsNothingUntilThePageRunsThenEverythingOnce() {
        let page = Page()
        var sender = page.sender()
        sender.show(request(.diff(payload: diff, collapsed: ["b.ts", "a.ts"])))
        #expect(page.commands.isEmpty)

        sender.pageLoaded()
        sender.show(request(.diff(payload: diff, collapsed: ["b.ts", "a.ts"])))

        #expect(page.commands == ["setAppearance", "showDiff"])
        #expect(page.arguments[1]["c"] as? [String] == ["a.ts", "b.ts"])
        #expect(page.arguments[1]["n"] as? Int == sender.shown)
    }

    @Test func aFoldSendsTheFoldedPathsAndNotTheDiff() {
        let page = Page()
        var sender = page.sender()
        sender.pageLoaded()
        sender.show(request(.diff(payload: diff, collapsed: [])))
        let shown = sender.shown

        sender.show(request(.diff(payload: diff, collapsed: ["a.ts"])))
        sender.show(request(.diff(payload: diff, collapsed: [])))

        #expect(page.commands == ["setAppearance", "showDiff", "setCollapsed", "setCollapsed"])
        #expect(sender.shown == shown)
    }

    @Test func aNewTextSizeOrSchemeSendsOnlyTheAppearance() {
        let page = Page()
        var sender = page.sender()
        sender.pageLoaded()
        sender.show(request(.file(payload: diff)))

        sender.show(request(.file(payload: diff), appearance: dark))
        sender.show(request(.file(payload: diff), appearance: dark))

        #expect(page.commands == ["setAppearance", "showFile", "setAppearance"])
    }

    @Test func newContentIsShownUnderANewNumber() {
        let page = Page()
        var sender = page.sender()
        sender.pageLoaded()
        sender.show(request(.file(payload: "{\"text\":\"a\"}")))
        let first = sender.shown

        sender.show(request(.file(payload: "{\"text\":\"b\"}")))

        #expect(page.commands == ["setAppearance", "showFile", "showFile"])
        #expect(sender.shown == first + 1)
    }

    @Test func theLanguageGoesAheadOfTheTextOnce() {
        let page = Page()
        var sender = page.sender()
        sender.pageLoaded()

        sender.show(request(nil, language: "typescript"))
        sender.show(request(nil, language: "typescript"))
        sender.show(request(.file(payload: diff), language: "typescript"))
        sender.show(request(.file(payload: diff), language: "swift"))

        #expect(page.commands == ["setAppearance", "prepare", "showFile"])
    }

    /// The pool empties a page when its screen goes; the next screen shows its content afresh, even the same content.
    @Test func aClearedPageShowsTheSameContentAgain() {
        let page = Page()
        var sender = page.sender()
        sender.clear()
        #expect(page.commands.isEmpty)

        sender.pageLoaded()
        sender.show(request(.file(payload: diff)))
        sender.clear()
        sender.clear()
        sender.show(request(.file(payload: diff)))

        #expect(page.commands == ["setAppearance", "showFile", "clear", "showFile"])
    }

    @Test func aPageWhoseProcessEndedHearsEverythingAgain() {
        let page = Page()
        var sender = page.sender()
        sender.pageLoaded()
        sender.show(request(.diff(payload: diff, collapsed: ["a.ts"])))

        sender.pageLost()
        sender.show(request(.diff(payload: diff, collapsed: ["a.ts"])))
        #expect(page.commands == ["setAppearance", "showDiff"])

        sender.pageLoaded()
        #expect(page.commands == ["setAppearance", "showDiff", "setAppearance", "showDiff"])
    }

    @Test func sendingEncodesNothing() {
        let encodes = CodeViewerPayload.EncodeCount()
        CodeViewerPayload.$encodes.withValue(encodes) {
            let page = Page()
            var sender = page.sender()
            sender.pageLoaded()
            sender.show(request(.diff(payload: diff, collapsed: [])))
            sender.show(request(.diff(payload: diff, collapsed: ["a.ts"]), appearance: dark))
            sender.clear()
        }
        #expect(encodes.value == 0)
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
