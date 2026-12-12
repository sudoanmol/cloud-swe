#if DEBUG
import Foundation

/// The account that tries to break every screen: `-sample worst`. Each value is one a real account could hold — a
/// name with no spaces, a one-letter title, a missing title, a count in the hundreds, text in other scripts, a
/// year-old date — so a screen that clips, overlaps or squeezes shows it here and not in someone's hands.
nonisolated extension SampleState {
    static var worstCase: SampleState {
        var state = SampleState()
        state.account = Sample.account(login: "thisisaverylongusernamethatisallowed-on-github", name: nil)
        state.repositories = Worst.repositories
        state.environments = Worst.environments

        // A running chat where every field is at its longest, with a transcript to match.
        let long = Sample.session(
            title: Worst.unbrokenTitle, run: .running("run-worst"), repos: [Sample.repo(url: Worst.repoURL)],
            secretRequests: [Worst.secretRequest], todos: Worst.todos, backgroundCommands: Worst.backgroundCommands,
            usage: Sample.usage(totalTokens: 1_234_567_890, cost: 12_345.67), updatedAt: Sample.ago(minutes: 1))
        state.add(long, preview: Worst.paragraph, entries: Worst.entries)
        state.live[ConversationRef(session: long.id, conversation: long.activeConversationId)] = Sample.live(
            tools: [
                Sample.toolActivity(arguments: ["command": .string(Worst.command)], outcome: .running(output: nil))
            ])

        // A chat that asks a question whose every part runs long.
        state.add(
            Sample.session(
                title: "Paramètres de confidentialité et de sécurité: migrate every preference screen",
                run: .running("run-question"), questions: [Worst.question], updatedAt: Sample.ago(minutes: 3)),
            preview: "Needs an answer before it can go on.")

        state.summaries += [
            // The shortest a chat can be.
            Sample.summary(title: "J", preview: "ok", repo: "a/b", updatedAt: Sample.ago(minutes: 9)),
            // Nothing to show: no title, no preview, no repository.
            Sample.summary(title: nil, preview: nil, repo: nil, updatedAt: Sample.ago(hours: 1)),
            // A count in the hundreds.
            Sample.summary(
                title: "Answer the questions from the migration", preview: "Waiting on you.",
                run: .running("run-many"), openRequests: 128, updatedAt: Sample.ago(hours: 2)),
            // Other scripts, an emoji and a right-to-left run in one title.
            Sample.summary(
                title: "🦊 修复计分板的深色模式 نور الهدى عبد الرحمن 👩🏽‍💻",
                preview: "Đặng Thị Ngọc Hân đã mở một pull request.", repo: "王秀英/计分板",
                updatedAt: Sample.ago(hours: 6)),
            // Markup and a line break that must show as plain text on one line.
            Sample.summary(
                title: "<script>alert(1)</script> **bold** &amp;\nLine two", preview: "  Sam   Lee  left a note.\nLine two",
                updatedAt: Sample.ago(days: 1)),
            // A failure whose reason is a paragraph.
            Sample.summary(
                title: "Audit the sandbox_not_ready path across every provider adapter",
                run: Sample.failure(.refused, message: Worst.paragraph, run: "run-failed"),
                repo: Worst.repoName, updatedAt: Sample.ago(days: 9)),
            // Old enough that "3w" or "Mon" would mislead: these show a date.
            Sample.summary(title: "Last year's spike", preview: "Parked.", updatedAt: Sample.ago(days: 400)),
        ]
        // Enough running chats that the filter's count has two digits.
        for index in 1...11 {
            state.summaries.append(
                Sample.summary(
                    title: "Parallel migration shard \(index) of 11", preview: "Running the suite.",
                    run: .running(RunID("run-shard-\(index)")), repo: Worst.repoName,
                    updatedAt: Sample.ago(hours: Double(index))))
        }
        state.changes = Worst.changes
        state.refs = Sample.gitRefs(
            repo: Worst.repoName, branch: "anmolhurkat15/anm-1234-" + Worst.slug,
            refs: [
                .init(name: "origin/main", remote: true, sha: "9f2c1e7a4b8d"),
                .init(name: "origin/release/2026.12.0-" + Worst.slug, remote: true, sha: "51be0d93a6f1"),
            ])
        state.directories[""] = Sample.directory("", entries: Worst.files)
        return state
    }
}

/// The values `worstCase` is built from.
private nonisolated enum Worst {
    static let slug = "customer-feedback-from-enterprise-onboarding"
    static let repoName = "northwind-industries-holdings/\(slug)"
    static let repoURL = "https://github.com/\(repoName)"
    static let unbrokenTitle = "Benachrichtigungseinstellungen_NotificationPreferencesCoordinator_refactor_v12_final"
    static let path = "packages/platform-infrastructure/src/features/notification-preferences/coordinators/NotificationPreferencesCoordinator+EnterpriseOnboarding.generated.swift"
    static let command = "pnpm --filter @northwind/platform-infrastructure exec vitest run --reporter=verbose --coverage --testNamePattern='NotificationPreferencesCoordinator' && pnpm lint"
    static let url = "https://example.com/workspaces/acme/projects/q3-launch/docs/9f8e7d6c5b4a?tab=comments&filter=unresolved"
    static let paragraph = "the provider refused the request because the organisation's monthly spending limit was reached, and it will keep refusing every request from this workspace until an owner raises the limit in the billing settings or the month ends"

    static var repositories: [AccessibleRepository] {
        [
            Sample.repository(repoName, isPrivate: true, pushedAt: Sample.ago(minutes: 1)),
            Sample.repository("a/b", pushedAt: Sample.ago(days: 400)),
            Sample.repository("王秀英/计分板", defaultBranch: "release/2026.12.0-\(slug)", pushedAt: Sample.ago(days: 9)),
            Sample.repository("thisisaverylongusernamethatisallowed-on-github/IMG_20250914_183022_HDR_portrait_edited_edited", pushedAt: nil),
        ]
    }

    static var environments: [EnvironmentView] {
        [
            Sample.environment(
                "production-eu-central-1-blue-green-canary-environment",
                variables: [
                    "NEXT_PUBLIC_FEATURE_FLAG_ENABLE_EXPERIMENTAL_CHECKOUT_FLOW_V2": Sample.variable(url),
                    "A": Sample.variable("1"),
                    "EMPTY": Sample.variable(""),
                ],
                secrets: [
                    "NORTHWIND_INDUSTRIES_HOLDINGS_PAYMENT_GATEWAY_WEBHOOK_SIGNING_SECRET": Sample.networkSecret([
                        "payments.eu-central-1.gateway.northwind-industries-holdings.example.com", "api.stripe.com",
                        "hooks.example.org", "a.test", "b.test", "c.test",
                    ]),
                    "K": Sample.networkSecret(["a.test"]),
                ]),
            Sample.environment("x", variables: [:], secrets: [:]),
        ]
    }

    static var secretRequest: SecretRequest {
        Sample.secretRequest(
            environment: "production-eu-central-1-blue-green-canary-environment",
            name: "NORTHWIND_INDUSTRIES_HOLDINGS_PAYMENT_GATEWAY_WEBHOOK_SIGNING_SECRET",
            hosts: [
                "payments.eu-central-1.gateway.northwind-industries-holdings.example.com", "api.stripe.com",
                "hooks.example.org",
            ],
            reason: "To verify webhooks from the payment gateway in the checkout route, \(paragraph).")
    }

    static var question: Question {
        Sample.question(
            id: QuestionID(Sample.uuid(900)),
            items: [
                Sample.questionItem(
                    "Which of the notification preference screens should move to the new coordinator first, given that the enterprise onboarding flow depends on all of them?",
                    header: "Benachrichtigungseinstellungen",
                    options: [
                        (
                            "Senior Product Design Engineer, Platform Infrastructure onboarding screens",
                            "Recommended. \(paragraph)."
                        ),
                        ("No", "x"),
                        (unbrokenTitle, url),
                        ("王秀英", "نور الهدى عبد الرحمن"),
                    ], multiSelect: true)
            ])
    }

    static var todos: [Todo] {
        [
            Sample.todo(1, "Move \(unbrokenTitle) behind the coordinator and delete the old path", status: .inProgress),
            Sample.todo(2, "x", status: .pending),
        ] + (3...24).map { Sample.todo($0, "Migrate preference screen \($0)", status: .pending) }
    }

    static var backgroundCommands: [BackgroundCommand] {
        [
            Sample.backgroundCommand(command, startedAt: Sample.ago(days: 2)),
            Sample.backgroundCommand("x", state: Sample.exited(code: 137, at: Sample.ago(days: 1)), startedAt: Sample.ago(days: 2)),
        ]
    }

    static var entries: [Entry] {
        [
            Sample.user("Move the preferences. The spec is at \(url) and the file is \(path)."),
            Sample.assistant(
                "The coordinator lives in [\(path):1284](\(path):1284). \(paragraph.capitalized). See \(url).",
                reasoning: paragraph),
            Sample.tool("read", arguments: ["path": .string(path)], outcome: .succeeded(output: nil), id: "3"),
            Sample.tool(
                "edit", arguments: ["path": .string(path)], outcome: .succeeded(output: nil), id: "4",
                details: .object(["patch": .string(Sample.proxyPatch)])),
            Sample.tool(arguments: ["command": .string(command)], outcome: .succeeded(output: Sample.testOutput), id: "5"),
        ]
    }

    static var changes: Changes {
        Sample.changes(
            repo: slug,
            files: [
                Sample.fileChange(path, added: 123_456, removed: 98_765),
                Sample.fileChange("a", status: .added, added: 1, removed: 0, patch: nil),
                Sample.fileChange("docs/Q3 Board Deck — FINAL (revised) v12 [approved by legal].pdf", added: nil, removed: nil, patch: nil),
            ])
    }

    static var files: [FileEntry] {
        [
            Sample.folder("packages-platform-infrastructure-notification-preferences-coordinators"),
            Sample.file("IMG_20250914_183022_HDR_portrait_edited_edited.HEIC", size: 1_234_567_890),
            Sample.file("Q3 Board Deck — FINAL (revised) v12 [approved by legal].pdf"),
            Sample.file("a", size: 0),
        ]
    }
}
#endif
