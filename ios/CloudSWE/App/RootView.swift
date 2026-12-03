import SwiftUI

/// The app's first view: the screen gallery when a debug launch asks for one, otherwise the app itself.
struct RootView: View {
    let options: LaunchOptions
    @State private var navigator = Navigator()

    var body: some View {
        content.environment(navigator)
    }

    @ViewBuilder private var content: some View {
        #if DEBUG
        if options.screen != nil {
            GalleryHost(options: options)
        } else {
            app
        }
        #else
        app
        #endif
    }

    /// The signed-in app is wired in Phase 3; until then a build without `-screen` opens the gallery index.
    @ViewBuilder private var app: some View {
        #if DEBUG
        GalleryHost(options: options)
        #else
        Color.clear
        #endif
    }
}
