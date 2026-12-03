import Foundation

/// Where the app talks to, and the one redirect the server accepts for sign-in.
nonisolated enum AppConfig {
    /// The deployed server. A debug build can point elsewhere with the launch argument `-server <url>`.
    static let defaultServer = URL(string: "https://cloud-swe-server.sudoanmol.workers.dev")!

    static let signInRedirect = URL(string: "com.anmolhurkat.cloudswe:/sign-in")!
    static let signInScheme = "com.anmolhurkat.cloudswe"
}
