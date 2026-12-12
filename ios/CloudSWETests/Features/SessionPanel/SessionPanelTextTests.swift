import Foundation
import Testing

@testable import CloudSWE

@Suite struct SessionPanelTextTests {
    // MARK: The panel

    @Test func theHeaderNamesTheStatusAndTheFullRepository() {
        #expect(SessionPanelText.header(SampleState.darkModeChat) == "Done · sudoanmol/bubbles")
    }

    @Test func aHeaderWithoutARepositoryIsTheStatusAlone() {
        let session = Sample.session(title: "Try E2B desktop sandboxes", repos: [])
        #expect(SessionPanelText.header(session) == "Done")
    }

    @Test(arguments: [
        ("https://github.com/sudoanmol/bubbles", "sudoanmol/bubbles"),
        ("https://github.com/sudoanmol/bubbles.git", "sudoanmol/bubbles"),
        ("https://git.example.com/team/repo", "git.example.com/team/repo"),
        ("not a url", "not a url"),
    ])
    func aRepositoryIsNamedTheWayThePanelShowsIt(_ address: String, _ name: String) {
        #expect(SessionPanelText.repoName(address) == name)
    }

    @Test func usageIsTheBoardsLine() {
        #expect(SessionPanelText.usage(Sample.usage()) == "184k tokens · $1.42")
        #expect(SessionPanelText.usage(Sample.usage(totalTokens: 999, cost: 0.5)) == "999 tokens · $0.50")
        #expect(SessionPanelText.usage(Sample.usage(totalTokens: 1, cost: 0)) == "1 token · $0.00")
        #expect(SessionPanelText.usage(Sample.usage(totalTokens: 1_500_000, cost: 12.5)) == "1.5M tokens · $12.50")
    }

    @Test func aCostUnderACentIsNotShownAsFree() {
        #expect(SessionPanelText.usage(Sample.usage(totalTokens: 44_800, cost: 0.0049)) == "44.8k tokens · <$0.01")
        #expect(SessionPanelText.money(0.0001) == "<$0.01")
        #expect(SessionPanelText.money(0) == "$0.00")
        #expect(SessionPanelText.money(0.01) == "$0.01")
    }

    @Test func theCommandCountSaysRunningFirst() {
        #expect(SessionPanelText.commandCount(running: 2, ended: 3) == "2 running")
        #expect(SessionPanelText.commandCount(running: 0, ended: 1) == "1 ended")
        #expect(SessionPanelText.commandCount(running: 0, ended: 0) == nil)
    }

    @Test func aFileCountReadsLikeTheBoard() {
        #expect(SessionPanelText.fileCount(6) == "6 files")
        #expect(SessionPanelText.fileCount(1) == "1 file")
    }

    // MARK: Background commands

    @Test func aRunningCommandSaysHowLongItHasRun() {
        let command = Sample.backgroundCommand(state: .running(stopping: false), startedAt: Sample.ago(minutes: 12))
        #expect(SessionPanelText.commandLine(command, asleep: false, now: Sample.now) == "Running · 12m")
    }

    @Test func stoppingReadsDifferentlyWhenTheSandboxIsAsleep() {
        let command = Sample.backgroundCommand(state: .running(stopping: true))
        #expect(SessionPanelText.commandLine(command, asleep: true, now: Sample.now) == "Stopping when the sandbox wakes")
        #expect(SessionPanelText.commandLine(command, asleep: false, now: Sample.now) == "Stopping")
    }

    @Test func aFinishedOrFailedCommandCarriesItsExitAndAge() {
        let finished = Sample.backgroundCommand(
            state: Sample.exited(code: 0, at: Sample.ago(minutes: 2)))
        #expect(
            SessionPanelText.commandLine(finished, asleep: true, now: Sample.now) == "Finished · exit 0 · 2m ago")

        let failed = Sample.backgroundCommand(
            "pnpm lint", state: Sample.exited(code: 1, at: Sample.ago(minutes: 8)))
        #expect(
            SessionPanelText.commandLine(failed, asleep: true, now: Sample.now) == "Failed · exit 1 · 8m ago")
    }

    @Test func aStoppedOrLostCommandSaysItsOwnWords() {
        let stopped = Sample.backgroundCommand(
            state: Sample.exited(code: 143, termination: .stopped, at: Sample.ago(minutes: 2)))
        #expect(SessionPanelText.commandLine(stopped, asleep: false, now: Sample.now) == "Stopped · 2m ago")

        let lost = Sample.backgroundCommand(
            state: .lost(.init(reason: "we can't tell if it finished", endedAt: Sample.ago(minutes: 20))))
        #expect(
            SessionPanelText.commandLine(lost, asleep: false, now: Sample.now)
                == "Lost · we can't tell if it finished")
    }

    @Test func aStaleCheckOnlyShowsWhileTheCommandIsOpen() {
        let fresh = Sample.backgroundCommand(
            state: .running(stopping: false), startedAt: Sample.ago(minutes: 1))
        #expect(SessionPanelText.checkedNote(fresh, now: Sample.now) == nil)

        let stale = staleCommand()
        #expect(SessionPanelText.checkedNote(stale, now: Sample.now) == "checked 2m ago")

        let ended = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        #expect(SessionPanelText.checkedNote(ended, now: Sample.now) == nil)
    }

    @Test func theRowSubtitleAddsTheCheckWhenItMatters() {
        #expect(
            SessionPanelText.commandSubtitle(staleCommand(), asleep: false, now: Sample.now)
                == "Running · 12m · checked 2m ago")
    }

    private func staleCommand() -> BackgroundCommand {
        BackgroundCommand(
            id: BackgroundCommandID(Sample.uuid(for: "pnpm dev")), command: "pnpm dev",
            cwd: "/home/user/cloud-swe", conversationId: "1", startedAt: Sample.ago(minutes: 12),
            checkedAt: Sample.ago(minutes: 2), state: .running(stopping: false))
    }

    @Test func theOutputPillsCarryTheStateAndTheHomePath() {
        let finished = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        #expect(SessionPanelText.statePill(finished) == "Exit 0")
        #expect(SessionPanelText.statePillKind(finished) == .success)

        let failed = Sample.backgroundCommand("pnpm lint", state: Sample.exited(code: 1))
        #expect(SessionPanelText.statePill(failed) == "Exit 1")
        #expect(SessionPanelText.statePillKind(failed) == .error)

        #expect(SessionPanelText.homePath("/home/user/cloud-swe") == "~/cloud-swe")
        #expect(SessionPanelText.homePath("/home/user") == "~")
        #expect(SessionPanelText.homePath("/opt/repo") == "/opt/repo")
    }

    @Test func theSandboxLineSaysWhyItIsNotRunning() {
        #expect(SessionPanelText.sandboxBanner(Open(.running)) == nil)
        #expect(SessionPanelText.sandboxBanner(Open(.stopped)) == "Sandbox stopped")
        #expect(SessionPanelText.sandboxBanner(Open(.starting)) == "Sandbox starting")
        #expect(SessionPanelText.sandboxBanner(Open(.deleted)) == "Sandbox deleted")
        #expect(SessionPanelText.sandboxBanner(Open(.unreachable)) == "Sandbox unreachable")
        #expect(SessionPanelText.sandboxRowValue(Open(.stopped)) == "Asleep")
        #expect(SessionPanelText.sandboxRowValue(Open(.deleted)) == "Deleted")
    }

    @Test func aCommandShowsAFolderOnlyWhenItIsNotTheWorkspaceRoot() {
        #expect(SessionPanelText.workingFolder("/home/user") == nil)
        #expect(SessionPanelText.workingFolder("/home/user/") == nil)
        #expect(SessionPanelText.workingFolder("/workspace/0b9c1c64-8f61-4a43-b3e1-5a2f1c5e9a10") == nil)
        #expect(SessionPanelText.workingFolder("/home/user/cloud-swe") == "~/cloud-swe")
        #expect(SessionPanelText.workingFolder("/opt/repo") == "/opt/repo")
    }

    @Test func durationsReadLikeTheBoard() {
        #expect(SessionPanelText.duration(14.2) == "14.2 s")
        #expect(SessionPanelText.duration(12 * 60) == "12m")
        #expect(SessionPanelText.elapsed(45) == "45s")
        #expect(SessionPanelText.elapsed(12 * 60) == "12m")
        #expect(SessionPanelText.elapsed(3_720) == "1h 2m")
    }
}
