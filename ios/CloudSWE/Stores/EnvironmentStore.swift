import Foundation
import Observation

/// The account's environments, for Settings, one environment's screen and the new chat's picker. Each mutation replaces
/// the held `EnvironmentView` with the server's answer and returns, so a sheet closes as soon as the server took the
/// change; the list is then read again behind it (no stream tells the app of a change made elsewhere). A refused
/// mutation throws `ServiceError`. A read that fails after a change the server accepted is
/// not that change failing: it shows on the list as a stale-list failure. Only the environments' names are kept on
/// the phone, never a variable's value: a menu lists them from the last launch until the server answers.
@Observable
final class EnvironmentStore {
    /// In name order. The route has no pages.
    let environments: RemoteList<EnvironmentView>

    private let service: any CloudService
    /// The names as the last launch left them. Nil when none were kept.
    private let keptNames: [String]?
    /// The read of the list that follows the newest change.
    @ObservationIgnored private var reread: Task<Void, Never>?

    init(
        service: any CloudService, kept: KeptAnswers = .none, now: @escaping @MainActor () -> Date = { .now }
    ) {
        self.service = service
        keptNames = kept.read(.environments)
        let keep: @MainActor ([EnvironmentView], [EnvironmentView]?) -> Void = { rows, _ in
            kept.write(rows.map(\.name), as: .environments)
        }
        environments = RemoteList(now: now, keep: keep) { _ in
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
        hold(try await service.putEnvironment(name))
    }

    func delete(_ name: String) async throws {
        try await service.deleteEnvironment(name)
        environments.apply { rows, _ in rows.removeAll { $0.name == name } }
        readAgain()
    }

    func setVariable(_ key: String, to value: String, in environment: String) async throws {
        hold(try await service.setVariable(key, in: environment, SetVariableRequest(value: value)))
    }

    func deleteVariable(_ key: String, in environment: String) async throws {
        hold(try await service.deleteVariable(key, in: environment))
    }

    /// Adds or replaces a network secret. The value passes through to the server and is not kept.
    func setNetworkSecret(
        _ key: String, value: String, hosts: [String], header: SecretHeader = .standard, in environment: String
    ) async throws {
        let request = SetNetworkSecretRequest(
            value: value, hosts: hosts, header: header.name, format: header.format)
        hold(try await service.setNetworkSecret(key, in: environment, request))
    }

    func deleteNetworkSecret(_ key: String, in environment: String) async throws {
        hold(try await service.deleteNetworkSecret(key, in: environment))
    }

    private func hold(_ view: EnvironmentView) {
        environments.apply { rows, isComplete in
            rows.place(view, isComplete: isComplete) { $0.name < $1.name }
        }
        readAgain()
    }

    /// Reads the list again without making the change's caller wait for it. A read that answers before an earlier one
    /// wins, and a change made while one is on its way is kept (`RemoteList.apply`).
    private func readAgain() {
        let environments = environments
        reread = Task { await environments.refresh() }
    }

    /// Waits for the read that follows the newest change, so a test can look at the result.
    func rereadSettled() async {
        await reread?.value
    }
}
