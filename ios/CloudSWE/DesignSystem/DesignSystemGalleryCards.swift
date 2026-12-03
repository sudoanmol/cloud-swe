import SwiftUI

// MARK: - 6. Code, Banners, Docked Request Card & Empty State

struct DSCardsGalleryView: View {
    private let sampleCodeLines: [DSCodeLine] = [
        DSCodeLine(id: 0, lineNumber: 41, text: "  const url = upstream(req)"),
        DSCodeLine(id: 1, lineNumber: 42, text: "- const res = await fetch(url, init)", highlight: .removed),
        DSCodeLine(
            id: 2,
            lineNumber: 42,
            text: "+ return retry(() => fetch(url, init), { attempts: 4, baseMs: 250, retryOn: [429, 502, 503] })",
            highlight: .added
        ),
        DSCodeLine(
            id: 3,
            lineNumber: 43,
            text: "  const docs = 'https://api.github.com/repos/sudoanmol/cloud-swe-rewrite/pulls/32'",
            highlight: .focused
        ),
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DSSpacing.lg) {
                Text("Code & Cards")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.contentMargin)

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Code Block (Space Wrap + Hanging Indent)", alignment: .grouped)
                    DSCodeBlock(lines: sampleCodeLines, showsLineNumbers: true, wrapsLines: true)
                        .padding(.horizontal, DSSpacing.dockMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Banner Cards", alignment: .grouped)
                    VStack(spacing: DSSpacing.sm) {
                        DSBannerCard(
                            "Sandbox stopped. Your next message starts it again with its files intact.",
                            style: .neutral(dotTone: .idle)
                        )
                        DSBannerCard(
                            "No connection. Showing chats from 2 minutes ago.",
                            style: .compact(systemImage: "wifi.slash")
                        )
                        DSBannerCard(
                            "The model is busy. Trying again in 12s",
                            subtitle: "Attempt 2. Your work is saved.",
                            style: .warning(systemImage: "arrow.clockwise")
                        )
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Docked Request Card", alignment: .grouped)
                    DSDockedRequestCard(
                        kicker: "Fake clock",
                        kickerSystemImage: "questionmark.circle",
                        title: "How should the test fake time?",
                        pager: .init(currentIndex: 0, totalCount: 2, onPrevious: nil, onNext: {})
                    ) {
                        HStack(alignment: .top, spacing: DSSpacing.md) {
                            Image(systemName: "checkmark.circle.fill")
                                .font(.system(size: 20))
                                .foregroundStyle(DSColor.accent)
                            VStack(alignment: .leading, spacing: 2) {
                                Text("node:test mock timers")
                                    .font(DSType.bodySemibold)
                                    .foregroundStyle(DSColor.textPrimary)
                                Text("Built into the runner we use, no new dependency.")
                                    .font(DSType.caption)
                                    .foregroundStyle(DSColor.textSecondary)
                            }
                            Spacer(minLength: 0)
                        }
                        .padding(DSSpacing.md)
                        .background(DSColor.accentSoft, in: RoundedRectangle(cornerRadius: DSRadius.lg, style: .continuous))
                        .overlay(
                            RoundedRectangle(cornerRadius: DSRadius.lg, style: .continuous)
                                .strokeBorder(DSColor.accent, lineWidth: 1.5)
                        )
                    } footer: {
                        HStack {
                            DSSecondaryButton("Decline", style: .plain) {}
                            Spacer()
                            DSPrimaryButton("Next", style: .accent, size: .regular) {}
                        }
                    }
                    .padding(.horizontal, DSSpacing.dockMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Empty State", alignment: .grouped)
                    DSGroupedCard {
                        DSEmptyStateView(
                            systemImage: "bubble.left.and.bubble.right",
                            title: "No chats yet",
                            message: "Start a task and Cloud SWE will code it in a cloud sandbox.",
                            actionTitle: "New chat",
                            action: {}
                        )
                        .frame(maxWidth: .infinity)
                        .padding(.vertical, DSSpacing.xl)
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }
            }
            .padding(.vertical, DSSpacing.lg)
        }
        .background(DSColor.background.ignoresSafeArea())
    }
}
