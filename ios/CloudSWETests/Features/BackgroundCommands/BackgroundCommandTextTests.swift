import Foundation
import Testing

@testable import CloudSWE

@Suite struct BackgroundCommandTextTests {
    @Test func aStaleCheckOnlyShowsWhileTheCommandIsOpen() {
        let fresh = Sample.backgroundCommand()
        #expect(BackgroundCommandText.checkedNote(fresh, now: Sample.now) == nil)

        let stale = fresh.seen(fresh.state, at: Sample.ago(minutes: 2))
        #expect(BackgroundCommandText.checkedNote(stale, now: Sample.now) != nil)

        let ended = Sample.backgroundCommand("pnpm build", state: Sample.exited())
        #expect(BackgroundCommandText.checkedNote(ended, now: Sample.now) == nil)
    }

    @Test func aCommandShowsAFolderOnlyWhenItIsNotTheWorkspaceRoot() {
        #expect(BackgroundCommandText.workingFolder("/home/user") == nil)
        #expect(BackgroundCommandText.workingFolder("/home/user/") == nil)
        #expect(BackgroundCommandText.workingFolder("/workspace/0b9c1c64-8f61-4a43-b3e1-5a2f1c5e9a10") == nil)
        #expect(BackgroundCommandText.workingFolder("/home/user/cloud-swe") == "~/cloud-swe")
        #expect(BackgroundCommandText.workingFolder("/opt/repo") == "/opt/repo")
        #expect(BackgroundCommandText.homePath("/home/user/cloud-swe") == "~/cloud-swe")
        #expect(BackgroundCommandText.homePath("/home/user") == "~")
        #expect(BackgroundCommandText.homePath("/opt/repo") == "/opt/repo")
    }

    @Test func aCommandsLineSaysHowItStands() {
        func line(_ state: BackgroundCommand.State, asleep: Bool = false) -> String {
            BackgroundCommandText.commandLine(Sample.backgroundCommand(state: state), asleep: asleep, now: Sample.now)
        }
        #expect(line(.starting) == "Starting")
        #expect(line(.running(stopping: true)) == "Stopping")
        #expect(line(.running(stopping: true), asleep: true) == "Stopping when the sandbox wakes")
        #expect(line(Sample.exited(code: 143, termination: .stopped)) == "Stopped · 2m ago")
        #expect(line(Sample.exited(code: 124, termination: .timeout)) == "Timed out · 2m ago")
        #expect(line(.unknown("paused")) == "Unknown state")
    }

    @Test func aCommandsTimeHasTenthsUnderAMinute() {
        #expect([14.2, 720, 3_840].map(BackgroundCommandText.duration) == ["14.2 s", "12m", "1h 4m"])
    }
}
