#if DEBUG
import SwiftUI

extension GalleryCatalog {
    /// Sign-in, in each of its states.
    static var auth: [GalleryEntry] {
        [
            GalleryEntry("sign-in") {
                SignInScreen(signIn: {})
            },
            GalleryEntry("sign-in", state: "signing-in") {
                SignInScreen(signIn: { try await Task.sleep(for: .seconds(600)) }, startsSigningIn: true)
            },
            GalleryEntry("sign-in", state: "failed") {
                SignInScreen(signIn: { throw ServiceError.noAnswer }, startsSigningIn: true)
            },
            GalleryEntry("sign-in", state: "sheet-closed") {
                SignInScreen(signIn: { throw CancellationError() }, startsSigningIn: true)
            },
        ]
    }
}
#endif
