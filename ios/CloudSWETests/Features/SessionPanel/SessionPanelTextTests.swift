import Foundation
import Testing

@testable import CloudSWE

@Suite struct SessionPanelTextTests {
    @Test(arguments: [
        ("https://github.com/sudoanmol/bubbles", "sudoanmol/bubbles"),
        ("https://github.com/sudoanmol/bubbles.git", "sudoanmol/bubbles"),
        ("https://git.example.com/team/repo", "git.example.com/team/repo"),
        ("not a url", "not a url"),
    ])
    func aRepositoryIsNamedTheWayThePanelShowsIt(_ address: String, _ name: String) {
        #expect(SessionPanelText.repoName(address) == name)
    }

    @Test func aCostUnderACentIsNotShownAsFree() {
        #expect(SessionPanelText.money(0.0049) == "<$0.01")
        #expect(SessionPanelText.money(0.0001) == "<$0.01")
        #expect(SessionPanelText.money(0) == "$0.00")
        #expect(SessionPanelText.money(0.01) == "$0.01")
    }

    @Test func thePanelsRowsSayWhatTheSandboxAndTheTokensAre() {
        let states: [Workspace.State] = [.stopped, .starting, .waiting, .deleted, .unreachable]
        #expect(states.map { SessionPanelText.sandboxRowValue(Open($0)) } == [
            "Sandbox asleep", "Sandbox starting", "Waiting for room", "Sandbox deleted", "Sandbox unreachable",
        ])
        #expect([1, 999, 1_500, 184_000, 2_000_000].map(SessionPanelText.tokens) == [
            "1 token", "999 tokens", "1.5k tokens", "184k tokens", "2M tokens",
        ])
    }
}
