import Foundation

/// Where the app talks to, and the one redirect the server accepts for sign-in.
nonisolated enum AppConfig {
    /// The server this build was made for: the build setting `CLOUD_SWE_SERVER`, which `ios/scripts/install-on-phone.sh`
    /// fills in. A debug build can point elsewhere with the launch argument `-server <url>`.
    static let defaultServer = (Bundle.main.object(forInfoDictionaryKey: "CloudSWEServer") as? String)
        .flatMap(URL.init(string:))!

    static let signInRedirect = URL(string: "com.anmolhurkat.cloudswe:/sign-in")!
    static let signInScheme = "com.anmolhurkat.cloudswe"
}
