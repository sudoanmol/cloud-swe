#if DEBUG
import SwiftUI

// MARK: - 4. Rows, Menus & Banners

struct DSRowsGalleryView: View {
    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DSSpacing.xl) {
                Text("Rows & Banners")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.screenMargin)

                VStack(alignment: .leading, spacing: 0) {
                    DSSectionHeader("Active")
                        .padding(.bottom, DSSpacing.xs)
                    DSChatListRow(
                        title: "Retry Git proxy pushes on 429",
                        preview: "Backoff is in. Running the proxy tests…",
                        statusTone: .running,
                        isRunning: true,
                        isEmphasized: true,
                        relativeTime: "1m",
                        repository: "cloud-swe"
                    )
                    DSChatListRow(
                        title: "Fix the flaky keep-alive test",
                        preview: "Needs you · 2 requests",
                        previewTone: .needsYou,
                        statusTone: .needsYou,
                        isEmphasized: true,
                        relativeTime: "4m",
                        repository: "cloud-swe"
                    )
                    DSChatListRow(
                        title: "Dark mode for the scoreboard",
                        preview: "Dark mode is in. I opened a pull request.",
                        statusTone: .unread,
                        isEmphasized: true,
                        relativeTime: "2h",
                        repository: "bubbles"
                    )
                    DSChatListRow(
                        title: "Audit the sandbox_not_ready path",
                        preview: "Run failed · the model key was rejected",
                        previewTone: .failed,
                        statusTone: .failed,
                        relativeTime: "Sat",
                        repository: "cloud-swe",
                        showsSeparator: false
                    )
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Settings Rows", alignment: .grouped)
                    DSGroupedCard {
                        DSSettingsRow(
                            title: "Anthropic key",
                            value: "Added",
                            badgeSystemImage: "key",
                            badgeTone: .key,
                            showsSeparator: true
                        )
                        DSSettingsRow(
                            title: "Default model",
                            value: "Opus 5.6 · Medium",
                            badgeSystemImage: "star",
                            badgeTone: .model,
                            showsSeparator: true
                        )
                        DSActionRow("Add variable", style: .accent(systemImage: "plus")) {}
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Panel & Menu Rows", alignment: .grouped)
                    DSGroupedCard {
                        DSMenuRow("Changes", systemImage: "plus.forwardslash.minus", layout: .leadingIcon, showsChevron: true) {
                            HStack(spacing: DSSpacing.sm) {
                                Text("6 files")
                                    .font(DSType.detail)
                                    .foregroundStyle(DSColor.textSecondary)
                                DSDiffCountLabel(additions: 412, deletions: 37, font: DSType.detail)
                            }
                        }
                        Rectangle().fill(DSColor.separatorSubtle).frame(height: DSSize.hairline)
                        DSMenuRow("Stop the run", systemImage: "stop.fill", layout: .trailingIcon, isDestructive: true) {}
                        Rectangle().fill(DSColor.separatorSubtle).frame(height: DSSize.hairline)
                        DSMenuRow("Rename", systemImage: "pencil", layout: .trailingIcon) {}
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Banner Cards", alignment: .grouped)
                    VStack(spacing: DSSpacing.sm) {
                        DSBannerCard(
                            "Sandbox stopped",
                            style: .neutral(dotTone: .idle)
                        )
                        DSBannerCard(
                            "No connection. Showing chats from 2 minutes ago.",
                            style: .compact(systemImage: "wifi.slash")
                        )
                        DSBannerCard(
                            "The model is busy. Trying again in 12s",
                            subtitle: "Attempt 2",
                            style: .warning(systemImage: "arrow.clockwise")
                        )
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }
            }
            .padding(.vertical, DSSpacing.lg)
        }
        .background(DSColor.background.ignoresSafeArea())
    }
}

// MARK: - 5. Composer & Docked Cards

struct DSComposerGalleryView: View {
    @State private var emptyDraft = ""
    @State private var typedDraft = "Here is the 429 body"
    @State private var voiceDraft = "Also retry on 502 and 503, and cap the wait at…"
    @State private var attachments: [DSComposerAttachment] = [
        DSComposerAttachment(id: "1", label: "Screenshot 1"),
        DSComposerAttachment(id: "2", label: "Screenshot 2"),
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DSSpacing.xl) {
                Text("Composer & Cards")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.screenMargin)

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Running + To-Do Strip", alignment: .grouped)
                    VStack(spacing: DSSpacing.sm) {
                        DSTodoStrip(
                            activeTitle: "Retry 429 and 5xx with jittered backoff",
                            progressText: "2 of 3",
                            progressFraction: 0.35
                        ) {}

                        DSComposerShell(
                            text: $emptyDraft,
                            placeholder: "Steer the agent…",
                            modelName: "Opus 5.6",
                            modelEffort: "Medium",
                            trailingAction: .stop,
                            onAdd: {},
                            onModelTap: {},
                            onVoiceTap: {},
                            onTrailingAction: {}
                        )
                    }
                    .padding(.horizontal, DSSpacing.dockMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Steer Strip + Attachments", alignment: .grouped)
                    VStack(spacing: DSSpacing.sm) {
                        DSComposerBannerStrip(
                            kicker: "Lands at the next step",
                            message: "Cap the wait at 60 seconds.",
                            onTap: {},
                            onDismiss: {}
                        )

                        DSComposerShell(
                            text: $typedDraft,
                            placeholder: "Steer the agent…",
                            modelName: "Opus 5.6",
                            modelEffort: "Medium",
                            attachments: attachments,
                            trailingAction: .sendEnabled,
                            onAdd: {},
                            onModelTap: {},
                            onVoiceTap: {},
                            onTrailingAction: {},
                            onRemoveAttachment: { id in
                                attachments.removeAll { $0.id == id }
                            }
                        )
                    }
                    .padding(.horizontal, DSSpacing.dockMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Voice Listening", alignment: .grouped)
                    DSComposerShell(
                        text: $voiceDraft,
                        placeholder: "Reply…",
                        modelName: "Opus 5.6",
                        modelEffort: "Medium",
                        mode: .listening(
                            DSVoiceWaveTrack(
                                barDuration: 0.06,
                                levels: [
                                    0, 0, 0.3, 0.7, 0.95, 0.6, 0.8, 0.35, 0.1, 0, 0, 0, 0.45, 0.9, 1, 0.75, 0.5, 0.85,
                                    0.6, 0.2, 0, 0, 0.25, 0.65, 0.9, 0.55, 0.3, 0.7, 0.4, 0.1, 0, 0,
                                ])),
                        trailingAction: .sendEnabled,
                        onAdd: {},
                        onModelTap: {},
                        onVoiceTap: {},
                        onTrailingAction: {},
                        onCancelVoice: {},
                        onConfirmVoice: {}
                    )
                    .padding(.horizontal, DSSpacing.dockMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Docked Request Card", alignment: .grouped)
                    DSDockedRequestCard(
                        kicker: "Fake clock",
                        kickerSystemImage: "questionmark.circle",
                        title: "How should the test fake time?",
                        pager: .init(currentIndex: 0, totalCount: 2, onPrevious: nil, onNext: {})
                    ) {
                        VStack(spacing: DSSpacing.sm) {
                            HStack(alignment: .top, spacing: DSSpacing.md) {
                                Image(systemName: "checkmark.circle.fill")
                                    .font(.system(size: 20))
                                    .foregroundStyle(DSColor.accent)
                                VStack(alignment: .leading, spacing: DSSpacing.lineGap) {
                                    Text("node:test mock timers")
                                        .font(DSType.bodyStrong)
                                        .foregroundStyle(DSColor.textPrimary)
                                    Text("Built into the runner we use, no new dependency.")
                                        .font(DSType.footnote)
                                        .foregroundStyle(DSColor.textSecondary)
                                }
                                Spacer(minLength: 0)
                            }
                            .padding(DSSpacing.md)
                            .background(DSColor.accentSoft, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
                            .overlay(
                                RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous)
                                    .strokeBorder(DSColor.accent, lineWidth: 1.5)
                            )
                        }
                    } footer: {
                        HStack {
                            DSSecondaryButton("Decline", style: .plain) {}
                            Spacer()
                            DSPrimaryButton("Next", style: .accent, size: .regular) {}
                        }
                    }
                    .padding(.horizontal, DSSpacing.dockMargin)
                }
            }
            .padding(.vertical, DSSpacing.lg)
        }
        .background(DSColor.background.ignoresSafeArea())
    }
}
#endif
