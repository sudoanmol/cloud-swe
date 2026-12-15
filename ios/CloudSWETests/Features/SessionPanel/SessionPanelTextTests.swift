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

    @Test func aStaleCheckOnlyShowsWhileTheCommandIsOpen() {
        let fresh = Sample.backgroundCommand(
            state: .running(stopping: false), startedAt: Sample.ago(minutes: 1))
        #expect(SessionPanelText.checkedNote(fresh, now: Sample.now) == nil)

        let stale = BackgroundCommand(
            id: BackgroundCommandID(Sample.uuid(for: "pnpm dev")), command: "pnpm dev",
            cwd: "/home/user/cloud-swe", conversationId: "1", startedAt: Sample.ago(minutes: 12),
            checkedAt: Sample.ago(minutes: 2), state: .running(stopping: false))
        #expect(SessionPanelText.checkedNote(stale, now: Sample.now) != nil)

        let ended = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        #expect(SessionPanelText.checkedNote(ended, now: Sample.now) == nil)
    }

    @Test func aCommandShowsAFolderOnlyWhenItIsNotTheWorkspaceRoot() {
        #expect(SessionPanelText.workingFolder("/home/user") == nil)
        #expect(SessionPanelText.workingFolder("/home/user/") == nil)
        #expect(SessionPanelText.workingFolder("/workspace/0b9c1c64-8f61-4a43-b3e1-5a2f1c5e9a10") == nil)
        #expect(SessionPanelText.workingFolder("/home/user/cloud-swe") == "~/cloud-swe")
        #expect(SessionPanelText.workingFolder("/opt/repo") == "/opt/repo")
        #expect(SessionPanelText.homePath("/home/user/cloud-swe") == "~/cloud-swe")
        #expect(SessionPanelText.homePath("/home/user") == "~")
        #expect(SessionPanelText.homePath("/opt/repo") == "/opt/repo")
    }
}
