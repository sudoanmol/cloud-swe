import SwiftUI

/// What the title pill says of a chat: its title, and "Running · cloud-swe" under it.
nonisolated struct ChatHeaderStatus: Hashable, Sendable {
    let title: String
    let word: String
    let tone: DSStatusTone
    /// The word, then the base repository's folder name when the chat has one.
    let line: String

    /// - Parameter holdsUncertainTool: a committed command's outcome is still unknown.
    init(session: Session, holdsUncertainTool: Bool) {
        self.init(
            title: session.title, repository: (session.repos.first(where: \.base) ?? session.repos.first)?.path,
            run: session.run, needsYou: !session.pendingRequests.isEmpty, holdsUncertainTool: holdsUncertainTool,
            sandbox: session.workspace, isArchived: session.archivedAt != nil)
    }

    /// The chat as its row in the list last said, for the header while the chat itself is on its way.
    init(listed: SessionSummary) {
        self.init(
            title: listed.title, repository: listed.baseRepo?.name, run: listed.run, needsYou: listed.needsYou,
            holdsUncertainTool: false, sandbox: nil, isArchived: listed.archivedAt != nil)
    }

    private init(
        title: String?, repository: String?, run: RunState, needsYou: Bool, holdsUncertainTool: Bool,
        sandbox: Workspace?, isArchived: Bool
    ) {
        self.title = title ?? "New chat"
        switch run {
        case .failed:
            (word, tone) = ("Failed", .failed)
        case _ where needsYou:
            (word, tone) = ("Needs you", .needsYou)
        case .uncertain:
            (word, tone) = ("Checking", .needsYou)
        case _ where holdsUncertainTool:
            (word, tone) = ("Checking", .needsYou)
        case .retrying:
            (word, tone) = ("Retrying", .needsYou)
        case .running where sandbox?.state.known == .starting:
            (word, tone) = ("Starting", .running)
        case .running where sandbox?.state.known == .waiting:
            (word, tone) = (SandboxWaitText.word(sandbox?.wait), .running)
        case .running:
            (word, tone) = ("Running", .running)
        case .cancelling:
            (word, tone) = ("Stopping", .running)
        case .waiting:
            (word, tone) = ("Waiting", .running)
        // A settled chat opened from Archived says so, and its menu offers Unarchive.
        case .cancelled:
            (word, tone) = isArchived ? ("Archived", .idle) : ("Stopped", .idle)
        case .idle, .completed, .unknown:
            (word, tone) = isArchived ? ("Archived", .idle) : ("Done", .done)
        }
        line = [word, repository.map(ChatText.shortName)].compactMap(\.self).joined(separator: " · ")
    }
}

/// Why a chat's sandbox can't start yet.
nonisolated enum SandboxWaitText {
    static func word(_ wait: Workspace.Wait?) -> String {
        switch wait?.for.known {
        case .memory: "Waiting for room"
        case .machine: "Waiting for a machine"
        case .starts: "Start limit reached"
        case .limit: "Sandbox limit reached"
        case .answer: "Waiting for an answer"
        case .sandbox: "Sandbox didn’t start"
        case nil: "Waiting"
        }
    }

    /// `Boat's start limit is reached. Waiting since 14:05, next try 14:20.`
    static func sentence(_ wait: Workspace.Wait, calendar: Calendar = .current, locale: Locale = .current) -> String {
        let reason: String? =
            switch wait.for.known {
            case .memory: "The sandbox server has no memory left."
            case .machine: "Boat can’t start sandboxes right now."
            case .starts: "Boat’s start limit is reached."
            case .limit: "Boat allows no more sandboxes at once."
            case .answer: "The sandbox service doesn’t answer."
            case .sandbox: "This chat’s sandbox didn’t start."
            case nil: nil
            }
        let style = Date.FormatStyle(locale: locale, calendar: calendar, timeZone: calendar.timeZone)
        /// With the weekday when it isn't the day the wait began on: a day's starts can take until tomorrow.
        func time(_ date: Date) -> String {
            let clock = style.hour().minute()
            return date.formatted(calendar.isDate(date, inSameDayAs: wait.since) ? clock : clock.weekday(.abbreviated))
        }
        let times = ["Waiting since \(time(wait.since))", wait.nextTryAt.map { "next try \(time($0))" }]
            .compactMap(\.self).joined(separator: ", ")
        return [reason, "\(times)."].compactMap(\.self).joined(separator: " ")
    }
}

/// The floating header of 09: back, the title pill that pulls down the session panel, and "…" with the chat's actions.
struct ChatHeader<Menu: View>: View {
    @Environment(Navigator.self) private var navigator

    let session: Session?
    /// The chat as the list last showed it: the pill's title and state until the chat's own session arrives.
    let listed: SessionSummary?
    let holdsUncertainTool: Bool
    @ViewBuilder let menu: () -> Menu

    /// Where the title pill sits on screen, for the panel that grows out of it.
    @State private var pillFrame: CGRect?

    var body: some View {
        let status =
            session.map { ChatHeaderStatus(session: $0, holdsUncertainTool: holdsUncertainTool) }
            ?? listed.map(ChatHeaderStatus.init(listed:))
        GlassEffectContainer(spacing: DSSpacing.sm) {
            HStack(spacing: DSSpacing.sm) {
                DSGlassCircleButton(icon: .back) { navigator.back() }

                if let status {
                    // One pill for both, so it stays the same view when the session takes over from the list's row.
                    // Until the session arrives the pill only names the chat: its panel has nothing to show.
                    DSTitlePill(
                        title: status.title, statusTone: status.tone, statusText: status.line,
                        action: session.map { session in { navigator.openPanel(of: session.id, from: pillFrame) } }
                    )
                    .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { pillFrame = $0 }
                } else {
                    Spacer(minLength: 0)
                }

                SwiftUI.Menu {
                    menu()
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 17, weight: .medium))
                        .foregroundStyle(DSColor.textPrimary)
                        .frame(width: DSSize.circleButton, height: DSSize.circleButton)
                        .contentShape(Circle())
                        .dsGlassSurface(in: Circle(), interactive: true)
                }
                .accessibilityLabel("Chat actions")
                .disabled(session == nil)
            }
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.top, DSSpacing.xs)
    }
}

/// What the "…" button's system `Menu` holds. A view of its own: whether it offers Stop depends on the composer's
/// draft, and read in the chat's own body that made every keystroke redraw the chat. The rename alert can't hang off
/// a menu's content, which goes away as the menu closes: `ChatHost` holds it.
struct ChatMenu: View {
    @Environment(Navigator.self) private var navigator
    let chat: ChatModel
    let session: Session
    let actions: ChatActions

    var body: some View {
        let context = ComposerContext(session: session)
        if chat.composer.offersStopInMenu(in: context) {
            // Through the composer, which puts the waiting messages back in the box.
            Button("Stop the run", systemImage: "stop.fill", role: .destructive) { chat.composer.stop(in: context) }
        }
        Button("Rename", systemImage: "pencil") { chat.renaming = ChatRename(session.id, title: session.title) }
        Button("Compact context", systemImage: "rectangle.compress.vertical") {
            Task { await actions.compact(chat) }
        }
        .disabled(chat.isCompacting)
        if session.archivedAt == nil {
            Button("Archive", systemImage: "archivebox") {
                navigator.leave(chat: session.id)
                Task { await actions.archive(session.id) }
            }
            .disabled(session.run.isWorking)
        } else {
            Button("Unarchive", systemImage: "square.and.arrow.up") {
                Task { await actions.unarchive(session.id) }
            }
        }
    }
}
