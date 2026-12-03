import SwiftUI

extension GalleryCatalog {
    /// Gallery screens exercising every design token, variant, and shared component in `DesignSystem/`.
    static var designSystem: [GalleryEntry] {
        DesignSystem.registerFonts()
        return [
            GalleryEntry("ds-colors", artboard: "Design System — Colours & Status") {
                DSColorsGalleryView()
            },
            GalleryEntry("ds-type", artboard: "Design System — Typography & Code") {
                DSTypeGalleryView()
            },
            GalleryEntry("ds-controls", artboard: "Design System — Chrome, Chips & Buttons") {
                DSControlsGalleryView()
            },
            GalleryEntry("ds-rows", artboard: "Design System — Rows, Menus & Banners") {
                DSRowsGalleryView()
            },
            GalleryEntry("ds-composer", artboard: "Design System — Composer & Strips") {
                DSComposerGalleryView()
            },
            GalleryEntry("ds-cards", artboard: "Design System — Code, Banners & Request Card") {
                DSCardsGalleryView()
            },
        ]
    }
}

// MARK: - 1. Colours & Status

private struct DSColorsGalleryView: View {
    private let surfaces: [(String, Color)] = [
        ("background", DSColor.background),
        ("surface", DSColor.surface),
        ("surfaceSubtle", DSColor.surfaceSubtle),
        ("surfaceMuted", DSColor.surfaceMuted),
        ("surfaceControl", DSColor.surfaceControl),
        ("invertedSurface", DSColor.invertedSurface),
    ]

    private let semantics: [(String, Color)] = [
        ("accent", DSColor.accent),
        ("accentText", DSColor.accentText),
        ("needsYou", DSColor.statusNeedsYou),
        ("needsYouText", DSColor.statusNeedsYouText),
        ("unread", DSColor.statusUnread),
        ("link", DSColor.link),
        ("success", DSColor.statusSuccess),
        ("successText", DSColor.statusSuccessText),
        ("error", DSColor.statusError),
        ("idle", DSColor.statusIdle),
    ]

    private let badges: [(String, Color)] = [
        ("badgeKey", DSColor.badgeKey),
        ("badgeModel", DSColor.badgeModel),
        ("badgeRepo", DSColor.badgeRepo),
        ("badgeEnv", DSColor.badgeEnvironment),
        ("badgeTheme", DSColor.badgeAppearance),
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DSSpacing.xl) {
                Text("Colours")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.contentMargin)

                swatchSection("Surfaces", items: surfaces)
                swatchSection("Accent & Status", items: semantics)
                swatchSection("Settings Badges", items: badges)

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Text Hierarchy", alignment: .grouped)
                    DSGroupedCard {
                        VStack(alignment: .leading, spacing: DSSpacing.sm) {
                            Text("textPrimary — Retry Git proxy pushes on 429")
                                .font(DSType.rowTitleSemibold)
                                .foregroundStyle(DSColor.textPrimary)
                            Text("textSecondary — Backoff is in. Running the proxy tests…")
                                .font(DSType.subheadline)
                                .foregroundStyle(DSColor.textSecondary)
                            Text("textTertiary — Read only. 214 lines · TypeScript")
                                .font(DSType.footnote)
                                .foregroundStyle(DSColor.textTertiary)
                            Text("link — src/theme.ts:42 · sudoanmol/bubbles#8")
                                .font(DSType.subheadlineMedium)
                                .foregroundStyle(DSColor.link)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(DSSpacing.lg)
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Status Dots, Diffs & Pills", alignment: .grouped)
                    DSGroupedCard {
                        VStack(alignment: .leading, spacing: DSSpacing.lg) {
                            HStack(spacing: DSSpacing.lg) {
                                DSStatusDot(tone: .running, size: .large, showsHalo: true)
                                DSStatusDot(tone: .needsYou, size: .large)
                                DSStatusDot(tone: .unread, size: .medium)
                                DSStatusDot(tone: .success, size: .medium)
                                DSStatusDot(tone: .failed, size: .large)
                                DSStatusDot(tone: .done, size: .small)
                            }
                            HStack(spacing: DSSpacing.lg) {
                                DSDiffCountLabel(additions: 412, deletions: 37, scale: .regular)
                                DSDiffCountLabel(additions: 38, deletions: 6, scale: .compact)
                            }
                            HStack(spacing: DSSpacing.xs) {
                                DSMetadataPill("Exit 0", systemImage: "checkmark", tone: .success)
                                DSMetadataPill("14.2 s", tone: .neutral)
                                DSMetadataPill("~/cloud-swe", tone: .neutral, isMonospaced: true)
                                DSMetadataPill("Lines 42–46", tone: .accent)
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(DSSpacing.lg)
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }
            }
            .padding(.vertical, DSSpacing.lg)
        }
        .background(DSColor.background.ignoresSafeArea())
    }

    private func swatchSection(_ title: String, items: [(String, Color)]) -> some View {
        VStack(alignment: .leading, spacing: DSSpacing.sm) {
            DSSectionHeader(title, alignment: .grouped)
            LazyVGrid(columns: [GridItem(.adaptive(minimum: 100), spacing: DSSpacing.sm)], spacing: DSSpacing.sm) {
                ForEach(items, id: \.0) { name, color in
                    VStack(alignment: .leading, spacing: DSSpacing.xs) {
                        RoundedRectangle(cornerRadius: DSRadius.md, style: .continuous)
                            .fill(color)
                            .frame(height: 44)
                            .overlay(
                                RoundedRectangle(cornerRadius: DSRadius.md, style: .continuous)
                                    .strokeBorder(DSColor.separatorSubtle, lineWidth: DSSize.hairline)
                            )
                        Text(name)
                            .font(DSType.monoLineNumber)
                            .foregroundStyle(DSColor.textSecondary)
                            .lineLimit(1)
                    }
                }
            }
            .padding(.horizontal, DSSpacing.screenMargin)
        }
    }
}

// MARK: - 2. Typography & Code

private struct DSTypeGalleryView: View {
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
            VStack(alignment: .leading, spacing: DSSpacing.xl) {
                VStack(alignment: .leading, spacing: DSSpacing.xs) {
                    Text("Cloud SWE")
                        .dsBrandWordmarkStyle()
                    Text("Hand off a task. It codes in a cloud sandbox.")
                        .font(DSType.leadBody)
                        .foregroundStyle(DSColor.textSecondary)
                }
                .padding(.horizontal, DSSpacing.contentMargin)

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("System Scale", alignment: .grouped)
                    DSGroupedCard {
                        VStack(alignment: .leading, spacing: DSSpacing.ms) {
                            Text("Chats — Screen Title 34")
                                .dsScreenTitleStyle()
                            Text("How should the test fake time? — Card 20")
                                .font(DSType.cardTitle)
                                .foregroundStyle(DSColor.textPrimary)
                            Text("Retry Git proxy pushes — Row Semibold 17")
                                .font(DSType.rowTitleSemibold)
                                .foregroundStyle(DSColor.textPrimary)
                            Text("Dark mode is in. The scoreboard follows the system setting. — Body 16")
                                .font(DSType.body)
                                .foregroundStyle(DSColor.textPrimary)
                            Text("Backoff is in. Running the proxy tests… — Subheadline 15")
                                .font(DSType.subheadline)
                                .foregroundStyle(DSColor.textSecondary)
                            Text("Lands at the next step · Tap to edit")
                                .dsMicroKickerStyle()
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(DSSpacing.lg)
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("JetBrains Mono & Inline Code", alignment: .grouped)
                    DSGroupedCard {
                        VStack(alignment: .leading, spacing: DSSpacing.ms) {
                            Text("STRIPE_API_KEY")
                                .font(DSType.monoTitle)
                                .foregroundStyle(DSColor.textPrimary)
                            Text("$ pnpm --filter server test proxy")
                                .font(DSType.monoCommandLarge)
                                .foregroundStyle(DSColor.textPrimary)
                            proseWithInlineCode
                            HStack(spacing: DSSpacing.md) {
                                DSInlineCode("git/proxy.ts")
                                DSInlineCode("src/theme.ts:42", tone: .link)
                                DSRepoLabel("cloud-swe")
                            }
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(DSSpacing.lg)
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Block Code (Space Wrap + Hanging Indent)", alignment: .grouped)
                    DSCodeBlock(lines: sampleCodeLines, showsLineNumbers: true, wrapsLines: true)
                        .padding(.horizontal, DSSpacing.dockMargin)
                }
            }
            .padding(.vertical, DSSpacing.lg)
        }
        .background(DSColor.background.ignoresSafeArea())
    }

    private var proseWithInlineCode: some View {
        var text = AttributedString("The switch lives in ")
        text.font = DSType.body
        text.foregroundColor = DSColor.textPrimary
        text += DSInlineCode.attributed("src/theme.ts:42", tone: .link)
        var tail = AttributedString(" and tests are in ")
        tail.font = DSType.body
        tail.foregroundColor = DSColor.textPrimary
        text += tail
        text += DSInlineCode.attributed("theme.test.ts", tone: .primary)
        return Text(text)
    }
}

// MARK: - 3. Chrome, Chips & Buttons

private struct DSControlsGalleryView: View {
    @State private var selectedChip = "All"
    private let chips: [(String, Int?, DSFilterChip.CountTone)] = [
        ("All", nil, .accent),
        ("Running", 2, .accent),
        ("Needs you", 2, .warning),
        ("Archived", nil, .neutral),
    ]

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: DSSpacing.xl) {
                Text("Controls")
                    .dsScreenTitleStyle()
                    .padding(.horizontal, DSSpacing.contentMargin)

                VStack(alignment: .leading, spacing: DSSpacing.md) {
                    DSSectionHeader("Floating Chat Header", alignment: .grouped)
                    GlassEffectContainer(spacing: DSSpacing.ms) {
                        HStack(spacing: DSSpacing.ms) {
                            DSGlassCircleButton(.back) {}
                            DSTitlePill(
                                title: "Retry Git proxy pushes",
                                statusTone: .running,
                                statusText: "Running · cloud-swe"
                            ) {}
                            DSGlassCircleButton(.more) {}
                        }
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)

                    GlassEffectContainer(spacing: DSSpacing.ms) {
                        HStack(spacing: DSSpacing.ms) {
                            DSTitlePill(
                                title: "Fix the flaky keep-alive test",
                                statusTone: .needsYou,
                                statusText: "Needs you · cloud-swe"
                            ) {}
                            DSGlassCircleButton(.filter) {}
                            DSGlassCircleButton(.compose, appearance: .accent) {}
                        }
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Filter & Dropdown Chips", alignment: .grouped)
                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: DSSpacing.sm) {
                            ForEach(chips, id: \.0) { title, count, tone in
                                DSFilterChip(title, count: count, countTone: tone, isSelected: selectedChip == title) {
                                    selectedChip = title
                                }
                            }
                        }
                        .padding(.horizontal, DSSpacing.contentMargin)
                    }

                    ScrollView(.horizontal, showsIndicators: false) {
                        HStack(spacing: DSSpacing.sm) {
                            DSDropdownChip("Changes", surface: .surface) {}
                            DSDropdownChip("retry-429 → origin/main", isMonospaced: true, surface: .surface) {}
                            DSDropdownChip("cloud-swe", systemImage: "folder", surface: .control) {}
                        }
                        .padding(.horizontal, DSSpacing.contentMargin)
                    }
                }

                VStack(alignment: .leading, spacing: DSSpacing.md) {
                    DSSectionHeader("Buttons", alignment: .grouped)
                    VStack(spacing: DSSpacing.sm) {
                        DSPrimaryButton("Continue with GitHub", systemImage: "terminal", style: .inverted, size: .large, fullWidth: true) {}
                        DSPrimaryButton("Save key", style: .accent, size: .large, fullWidth: true) {}
                        HStack(spacing: DSSpacing.sm) {
                            DSPrimaryButton("Enter secret", style: .accent, size: .compact) {}
                            DSSecondaryButton("Decline", style: .filled) {}
                            DSPrimaryButton("Stop", style: .destructiveTinted, size: .compact) {}
                        }
                        HStack(spacing: DSSpacing.sm) {
                            DSSecondaryButton("Try again", systemImage: "arrow.clockwise", style: .outlined) {}
                            DSSecondaryButton("Wrap", style: .surface) {}
                            DSSecondaryButton("I'll add it later", style: .plain) {}
                        }
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }

                VStack(alignment: .leading, spacing: DSSpacing.sm) {
                    DSSectionHeader("Sheet Headers", alignment: .grouped)
                    DSGroupedCard {
                        VStack(spacing: DSSpacing.md) {
                            DSSheetHeader(title: "Command") {
                                DSGlassCircleButton(.close, appearance: .subtle) {}
                            } trailing: {
                                DSGlassCircleButton(.copy, appearance: .subtle) {}
                            }
                            Divider().overlay(DSColor.separatorSubtle)
                            DSSheetHeader(title: "Work log", subtitle: "Worked for 6m 12s · 14 steps", showsGrabber: false) {}
                        }
                        .padding(.horizontal, DSSpacing.lg)
                        .padding(.bottom, DSSpacing.lg)
                    }
                    .padding(.horizontal, DSSpacing.screenMargin)
                }
            }
            .padding(.vertical, DSSpacing.lg)
        }
        .background(DSColor.background.ignoresSafeArea())
    }
}
