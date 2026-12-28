# Cloud tunnels rules

For `tunnels/`: the SSH tunnel daemon (`cloud-swe-tunnels`) and guest-side HTTPS redirector (`tunnels-guest`) that keep network-secret values outside cloud sandboxes (Boat, and future SSH-capable providers). The root [`AGENTS.md`](../AGENTS.md) applies too.

| Path     | Holds                                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/`  | `cloud-swe-tunnels`, in Go: opens inbound SSH tunnels to cloud sandboxes and runs the HTTPS proxy that injects secret headers                                                               |
| `guest/` | `tunnels-guest`, in Rust: `up` and `keep` redirect secret-bearing HTTPS connections inside the sandbox back through the SSH tunnel and supervise `sandbox-exec serve --unix /run/cswe/exec` |
| `image/` | Boat's snapshot recipe (`boat.sh`, `files/sandbox.sh`, `files/runc`)                                                                                                                        |
| `test/`  | `up.sh`, which checks `tunnels-guest up` and `sandbox-exec serve` on a disposable Linux machine                                                                                             |

## Rules

- **A secret value never reaches a log, an error or a sandbox.** An error may name a sandbox, a host and a status, nothing more.
- **The far end of a tunnel is the sandbox.** Which sandbox a connection comes from is the tunnel it came through, never what it says. Nothing is done over a tunnel before its host key is the one that the provider's API gave. Behind a provider's gateway (`host/gateway.go`) that key is the gateway's: the token names the sandbox, and the provider vouches for the rest of the way. The token lets anybody in, so it is a secret. The sandbox may open one kind of channel, a connection to a host with a rule, and what it says is in no log.
- **What the proxy holds has a total.** All sandboxes share its memory, so whatever it keeps for one counts toward `tunnelMost` and `tunnelMostAll` (`host/tunnels.go`). What waits in the SSH library counts in `host/unread.go`, so read a channel only through `reader` there, to its end, and say when it is used (`use`). A buffer of Go's HTTP code that grows needs a size in `host/proxy.go`.
- **`host/` runs on Linux and on a Mac,** where `scripts/dev-boat.sh` runs it for a local server. `guest/` and `image/` are only for the sandbox, so for Linux.

## Checks

| Command                                                  | Does                                                                     |
| -------------------------------------------------------- | ------------------------------------------------------------------------ |
| `tunnels/host/test.sh`, `tunnels/guest/test.sh`          | Unit tests in Linux containers; the first also vets `host/` for a Mac    |
| `sudo tunnels/test/up.sh <tunnels-guest> <sandbox-exec>` | Verifies firewall redirection on a disposable Linux machine (CI runs it) |
| `sudo deploy/test.sh <cloud-swe-tunnels>`                | Verifies `cloud-swe-tunnels.service` under systemd (CI runs it)          |
