import Foundation
import Observation

/// The account's environments, for Settings, one environment's screen and the new chat's picker. Each mutation replaces
/// the held `EnvironmentView` with the server's answer, reads the list again (no stream tells the app of a change made
/// elsewhere), and throws `ServiceError` when it is refused. A read that fails after a change the server accepted is
/// not that change failing: it shows on the list as a stale-list failure. Only the environments' names are kept on
/// the phone, never a variable's value: a menu lists them from the last launch until the server answers.
@Observable
final class EnvironmentStore {
    /// In name order. The route has no pages.
    let environments: RemoteList<EnvironmentView>

    private let service: any CloudService
    /// The names as the last launch left them. Nil when none were kept.
    private let keptNames: [String]?

    init(
        service: any CloudService, kept: KeptAnswers = .none, now: @escaping @MainActor () -> Date = { .now }
    ) {
        self.service = service
        keptNames = kept.read(.environments)
        environments = RemoteList(now: now, keep: { kept.write($0.map(\.name), as: .environments) }) { _ in
            (try await service.environments().environments, nil)
        }
    }

    /// The names a menu lists: the server's, or the last launch's until it answers. Nil while neither is known, and
    /// after a read that failed with nothing on screen.
    var names: [String]? {
        switch environments.state {
        case .loaded(let rows): rows.map(\.name)
        case .loading: keptNames
        case .failed: nil
        }
    }

    func environment(named name: String) -> EnvironmentView? {
        environments.rows.first { $0.name == name }
    }

    /// Creates the environment; naming one that exists answers it unchanged.
    func create(_ name: String) async throws {
        await hold(try await service.putEnvironment(name))
    }

    func delete(_ name: String) async throws {
        try await service.deleteEnvironment(name)
        environments.apply { rows, _ in rows.removeAll { $0.name == name } }
        await environments.refresh()
    }

    func setVariable(_ key: String, to value: String, in environment: String) async throws {
        await hold(try await service.setVariable(key, in: environment, SetVariableRequest(value: value)))
    }

    func deleteVariable(_ key: String, in environment: String) async throws {
        await hold(try await service.deleteVariable(key, in: environment))
    }

    /// Adds or replaces a network secret. The value passes through to the server and is not kept.
    func setNetworkSecret(
        _ key: String, value: String, hosts: [String], header: String = EnvironmentLimits.defaultHeader,
        in environment: String
    ) async throws {
        let request = SetNetworkSecretRequest(value: value, hosts: hosts, header: header)
        await hold(try await service.setNetworkSecret(key, in: environment, request))
    }

    func deleteNetworkSecret(_ key: String, in environment: String) async throws {
        await hold(try await service.deleteNetworkSecret(key, in: environment))
    }

    private func hold(_ view: EnvironmentView) async {
        environments.apply { rows, isComplete in
            rows.place(view, isComplete: isComplete) { $0.name < $1.name }
        }
        await environments.refresh()
    }
}
