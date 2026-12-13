import Foundation

nonisolated extension ToolActivity {
    /// An argument as a non-empty string.
    func argument(_ key: String) -> String? {
        if case .string(let value) = arguments?[key], !value.isEmpty { value } else { nil }
    }

    /// The output an outcome carries, whichever case it is.
    var outputText: String? {
        switch outcome {
        case .succeeded(let output), .running(let output): output
        case .failed(let failure): failure.output
        case .interrupted(let interrupted): interrupted.output
        case .uncertain(let uncertain): uncertain.output
        case .unavailable, .pending, .unknown: nil
        }
    }

    /// The number of the GitHub pull request a finished `gh pr create` printed the address of. Other commands that print
    /// one (`gh pr view`) only read it.
    var openedPullRequest: String? {
        guard name == "bash", argument("command")?.contains("pr create") == true,
            case .succeeded(let output?) = outcome
        else { return nil }
        for token in output.split(whereSeparator: { $0.isWhitespace || ",)\"'".contains($0) }) {
            guard token.hasPrefix("https://github.com/"), let marker = token.range(of: "/pull/") else { continue }
            let number = token[marker.upperBound...].prefix { $0.isNumber }
            if !number.isEmpty { return String(number) }
        }
        return nil
    }
}
