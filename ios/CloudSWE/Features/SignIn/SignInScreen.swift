import SwiftUI

/// Sign in: the brand and the one way in, GitHub. A sheet that closes without a code is not a failure
/// but is said plainly, because GitHub sometimes keeps the person on its own page instead of sending them back; any
/// other failure shows its plain message above the button, whose label becomes "Try again".
struct SignInScreen: View {
    let signIn: () async throws -> Void
    /// Starts the sign-in as the screen appears, for the gallery's signing-in and failed states.
    private let startsSigningIn: Bool

    @Environment(\.dynamicTypeSize) private var dynamicTypeSize

    @State private var isSigningIn = false
    @State private var failure: String?
    @State private var notice: String?

    init(
        signIn: @escaping () async throws -> Void, notice: String? = nil, startsSigningIn: Bool = false
    ) {
        self.signIn = signIn
        self.startsSigningIn = startsSigningIn
        _notice = State(initialValue: notice)
    }

    var body: some View {
        Group {
            if dynamicTypeSize.isAccessibilitySize {
                VStack(spacing: DSSpacing.lg) {
                    ScrollView {
                        brand.padding(.vertical, DSSpacing.xl)
                    }
                    bottomBar
                }
            } else {
                ZStack(alignment: .bottom) {
                    brand
                        .padding(.bottom, DSSpacing.emptyStateTop)
                        .frame(maxHeight: .infinity)
                    bottomBar
                }
            }
        }
        .background(DSColor.background.ignoresSafeArea())
        .toolbar(.hidden, for: .navigationBar)
        .task {
            if startsSigningIn { await start() }
        }
    }

    private var brand: some View {
        VStack(spacing: DSSpacing.sm) {
            Image(.terminalMark)
                .resizable()
                .foregroundStyle(DSColor.textOnAccent)
                .frame(width: 28, height: 28)
                .frame(width: 52, height: 52)
                .background(DSColor.accent, in: RoundedRectangle(cornerRadius: DSRadius.block, style: .continuous))
                .accessibilityHidden(true)

            Text("Cloud SWE")
                .dsWordmarkStyle()
                .multilineTextAlignment(.center)
        }
        .padding(.horizontal, DSSpacing.xxl)
        .frame(maxWidth: .infinity)
    }

    private var bottomBar: some View {
        VStack(spacing: DSSpacing.lg) {
            if let failure {
                DSBannerCard(title: failure, style: .error(systemImage: "exclamationmark.triangle"))
            } else if let notice {
                DSBannerCard(title: notice, style: .compact(systemImage: "arrow.uturn.backward"))
            }

            signInButton
        }
        .padding(.horizontal, DSSpacing.screenMargin)
        .padding(.bottom, DSSpacing.md)
    }

    private var signInButton: some View {
        Button {
            Task { await start() }
        } label: {
            HStack(spacing: DSSpacing.sm) {
                if isSigningIn {
                    ProgressView()
                        .tint(DSColor.textOnInverted)
                } else {
                    Image(.gitHubMark)
                        .resizable()
                        .frame(width: 20, height: 20)
                }

                Text(buttonTitle)
                    .font(DSType.bodyStrong)
            }
            .foregroundStyle(DSColor.textOnInverted)
            .frame(maxWidth: .infinity, minHeight: DSSize.buttonLarge)
            .background(DSColor.invertedSurface, in: Capsule())
            .contentShape(Capsule())
        }
        .buttonStyle(DSPressButtonStyle())
        .disabled(isSigningIn)
        .accessibilityLabel(isSigningIn ? "Signing in with GitHub" : buttonTitle)
    }

    private var buttonTitle: String {
        if isSigningIn { return "Signing in…" }
        return failure == nil ? "Continue with GitHub" : "Try again"
    }

    private func start() async {
        guard !isSigningIn else { return }
        isSigningIn = true
        failure = nil
        notice = nil
        do {
            try await signIn()
        } catch is CancellationError {
            // The screen going away cancels the task too; only a sheet that closed on its own needs saying: the person
            // closed it, or GitHub left them on its own page (after a password, a device check or a passkey).
            if !Task.isCancelled { notice = "GitHub didn't send you back. Tap Continue with GitHub again." }
        } catch {
            failure = Self.failureSentence(error)
        }
        isSigningIn = false
    }

    /// Why a sign-in failed, or nil when the person simply closed the sheet.
    static func failureSentence(_ error: any Error) -> String? {
        switch error {
        case is CancellationError: nil
        case SignInError.sheetFailed: "Couldn't open GitHub sign-in. Try again."
        case SignInError.unexpectedRedirect: "GitHub sent back something unexpected. Try again."
        case SignInError.notSaved: "Couldn't save your sign-in on this phone. Try again."
        default: ServiceError(thrown: error).sentence
        }
    }
}
