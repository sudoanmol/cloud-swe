import SwiftUI

/// Sign in: the brand, its tagline and the one way in, GitHub. A sheet that closes without a code is not a failure
/// but is said plainly, because GitHub sometimes keeps the person on its own page instead of sending them back; any
/// other failure shows its plain message above the button, whose label becomes "Try again".
struct SignInScreen: View {
    let auth: any Authenticating

    /// Starts the sign-in as the screen appears, for the gallery's signing-in and failed states.
    private let startsSigningIn: Bool

    private enum Phase: Equatable {
        case idle
        case signingIn
        case notice(String)
        case failed(String)

        var isSigningIn: Bool { self == .signingIn }
    }

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var phase: Phase
    @State private var started = false

    private static let tagline =
        "Hand off a task. It codes in a cloud sandbox and comes back with a pull request."

    init(auth: any Authenticating, notice: String? = nil, startsSigningIn: Bool = false) {
        self.auth = auth
        self.startsSigningIn = startsSigningIn
        _phase = State(initialValue: notice.map(Phase.notice) ?? .idle)
    }

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(spacing: DSSpacing.lg) {
                    ScrollView {
                        brandContent.padding(.vertical, DSSpacing.xl)
                    }

                    bottomBar
                        .padding(.horizontal, DSSpacing.screenMargin)
                        .padding(.bottom, DSSpacing.md)
                }
            } else {
                ZStack(alignment: .bottom) {
                    brandContent
                        .padding(.bottom, DSSpacing.emptyStateTop)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)

                    bottomBar
                        .padding(.horizontal, DSSpacing.screenMargin)
                        .padding(.bottom, DSSpacing.md)
                }
            }
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            guard startsSigningIn, !started else { return }
            started = true
            await signIn()
        }
    }

    // MARK: Brand

    private var brandContent: some View {
        VStack(spacing: DSSpacing.sm) {
            TerminalMark()
                .frame(width: 28, height: 28)
                .frame(width: 52, height: 52)
                .background(DSColor.accent, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))

            Text("Cloud SWE")
                .dsWordmarkStyle()
                .multilineTextAlignment(.center)

            Text(Self.tagline)
                .font(DSType.body)
                .foregroundStyle(DSColor.textTertiary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 300)
        }
        .padding(.horizontal, DSSpacing.xxl)
        .frame(maxWidth: .infinity)
    }

    // MARK: Bottom

    private var bottomBar: some View {
        VStack(spacing: DSSpacing.lg) {
            switch phase {
            case .failed(let message):
                DSBannerCard(message, style: .error(systemImage: "exclamationmark.triangle"))
            case .notice(let message):
                DSBannerCard(message, style: .compact(systemImage: "arrow.uturn.backward"))
            case .idle, .signingIn:
                EmptyView()
            }

            signInButton
        }
    }

    private var signInButton: some View {
        Button {
            Task { await signIn() }
        } label: {
            HStack(spacing: DSSpacing.sm) {
                if phase.isSigningIn {
                    ProgressView()
                        .tint(DSColor.textOnInverted)
                } else {
                    GitHubMark()
                        .frame(width: 20, height: 20)
                }

                Text(buttonTitle)
                    .font(DSType.bodyStrong)
            }
            .foregroundStyle(DSColor.textOnInverted)
            .frame(maxWidth: .infinity, minHeight: DSSize.buttonLarge)
            .background(DSColor.invertedSurface, in: Capsule())
            .frame(minHeight: DSSize.minTapTarget)
            .contentShape(Capsule())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(phase.isSigningIn)
        .accessibilityLabel(phase.isSigningIn ? "Signing in with GitHub" : buttonTitle)
    }

    private var buttonTitle: String {
        switch phase {
        case .signingIn: "Signing in…"
        case .failed: "Try again"
        case .idle, .notice: "Continue with GitHub"
        }
    }

    // MARK: Actions

    private func signIn() async {
        guard !phase.isSigningIn else { return }
        phase = .signingIn
        do {
            try await auth.signIn()
            phase = .idle
        } catch is CancellationError {
            // The screen going away cancels the task too; only a sheet that closed on its own needs saying.
            phase = Task.isCancelled ? .idle : .notice(AuthCopy.sheetClosed)
        } catch {
            phase = AuthCopy.signInFailure(error).map(Phase.failed) ?? .idle
        }
    }
}
