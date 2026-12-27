# Sandbox server rules

For `sandbox-host/`: a server of our own that runs each sandbox in a VM, and the way to sandboxes that run on somebody else's machines. The root [`AGENTS.md`](../AGENTS.md) applies too. Setting one up and looking after it: [`deploy/README.md`](deploy/README.md).

| Path      | Holds                                                                                                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `host/`   | `cswe-host`, in Go: the API, the database, sleep and wake, memory, the proxy that adds secret headers. With `-tunnels` it runs beside the app server instead, and reaches sandboxes elsewhere (`tunnel.go`, `tunnels.go`) with the same proxy and calls                         |
| `guest/`  | `cswe-exec`, in Rust: `serve` answers the host inside each VM, `supervise` runs one command of the agent's in any sandbox, `up` sends connections to hosts with a key into the tunnel. Their protocols are at the top of `src/serve/mod.rs`, `src/supervise.rs` and `src/up.rs` |
| `image/`  | What is installed in a sandbox, and the kernel. `boat.sh` is for sandboxes at Boat                                                                                                                                                                                              |
| `deploy/` | The installer, the systemd units, the firewall                                                                                                                                                                                                                                  |
| `test/`   | `torture.py`, which tries to lose work on a test server, and `checker.py`, which notices. `up.sh` tries `up` on a machine that is thrown away                                                                                                                                   |

The app server's client is `server/src/sandboxes/vm.ts`. [`specs/SandboxHost.tla`](../specs/SandboxHost.tla) models `host.go`, `sleep.go`, `wake`, `recover.go`, `room.go` and `store.go`.

## Rules

- **A memory image continues once.** Its use is recorded before the VM starts. Continuing it again would do the agent's work twice, on a disk that has moved on. The VM reads it for as long as it lives, so end the VM before the record forgets the image.
- **One VM per disk.** Prove that the old process is gone before every start.
- **Only a sandbox that isn't working sleeps to make room,** and nobody waits for a sandbox while holding `deciding`.
- **Nothing a VM says is trusted, nor its process,** which runs as a user of its own. That user owns its folder, so anything in there may be a link, or become one meanwhile. Reach its sockets with `dial` and its files with `open` or `os.OpenRoot` (`host/system.go`). Give each answer a longest size, and an error of our own when it can't be read. The log cuts long values and drops the lines of a sandbox that causes too many (`host/log.go`), so write to it only with `slog` and name the `sandbox`. An image is started as what the database says, never as its own `config.json` says.
- **Nobody else's code runs as root on the server.** What goes into an image is installed in a container (`image/build.sh`), from apt repositories whose key is checked, or in a fixed version.
- **A secret value never reaches a log, an error or a VM.** An error may name a sandbox, a host and a status, nothing more.
- **The far end of a tunnel is the sandbox.** Which sandbox a connection comes from is the tunnel it came through, never what it says. Nothing is done over a tunnel before its host key is the one that the provider's API gave. The sandbox may open one kind of channel, a connection to a host with a rule, and what it says is in no log.
- **What the proxy holds has a total.** All sandboxes share its memory, so whatever it keeps for one counts toward `most` and `mostAll` (`host/rules.go`), or their pair for tunnels (`host/tunnels.go`). What waits in the SSH library counts in `host/unread.go`, so read a channel only through `reader` there, to its end, and say when it is used (`use`). A buffer of Go's HTTP code that grows needs a size in `host/proxy.go`.
- **Every path to a VM's start has a way out:** the error, the delete, the crash (`recover.go`) and the shutdown.
- **The sandboxes never get the server's last memory:** a limit for all of them together (`cswe.slice` in `deploy/install.sh`). What makes room (`host/room.go`) begins above it, so change the two together.
- **Set none of huge pages, KSM or resizable memory** for a VM, and shared memory only until its first sleep (`toWake`). Otherwise every sleep writes all of its memory.
- **Not on somebody's sandboxes:** `torture.py` and `bun run test --vm` belong on a test server.

## Checks

| Command                                                   | Does                                                                                                                                                           |
| --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sandbox-host/host/test.sh`, `sandbox-host/guest/test.sh` | The unit tests, in containers                                                                                                                                  |
| `sudo sandbox-host/test/up.sh <cswe-exec>`                | Which connections go into a tunnel. On a machine that is thrown away: it changes the firewall. CI runs it                                                      |
| `sudo deploy/test.sh <cswe-host>`                         | The tunnels' service under its real systemd unit, whose rules the unit tests don't have. On a machine that is thrown away: it installs the service. CI runs it |
| `sandbox-host/deploy/test.sh`                             | The firewall's limits, the DNS server's settings, the reboot script and which disk is refused, in a container                                                  |
| `bun run verify`                                          | The model, with the others                                                                                                                                     |
| `bun run test --vm [file]`                                | The app server's side against a test server: `server/test/live/vm-*.test.ts`. Without a file also everything else, and `torture.py quick` over SSH             |
| `sudo python3 torture.py <what>`, on a test server        | Crashes at every step, memory and disk used up, an hour of everything. The crashes need a deploy with `GOFLAGS=-tags=crashpoints`                              |

After a change to sleep, wake or memory, run the crashes and the memory cases, not only the unit tests.

`cswe-exec` comes from the image, and a sandbox keeps the one it was made with. So before you change what `cswe-host` and `cswe-exec` say to each other, first build a way to bring the new one into sandboxes that exist. Otherwise the next deploy cuts off every chat's sandbox.

## Lessons

- Never mount the data with `discard`. A SATA SSD erased about 100 small pieces a second, and deleting one memory image that shares data with another left tens of thousands: every write waited for 10 to 67 seconds. The installer has the disk erased once a week instead, which stops writes for 4 seconds. In parts it is worse: Linux 6.8 erases a free stretch in full for each part that touches it.
- A VM boots with shared memory and wakes with private memory (`toWake`). Booted with private memory, its first sleep wrote all 8 GB, unused pages too: 35 seconds, or 100 for three at once. Now it writes what is used, in 3 and 6 seconds.
- Keep `vm.dirty_bytes` small. With Linux's default, sandboxes that went to sleep kept another one's `fsync` waiting for 42 seconds, and a killed VM took over 30 to end.
- On a SATA SSD, a sandbox that holds 5 GB takes 24 seconds to go to sleep. Meanwhile 99% of the `fsync`s in another one took under 0.5 seconds, against 17 ms without it. So idle ones go to sleep one after the other. A limit of 150 MB/s on the VM's unit (`IOWriteBandwidthMax`) brought that to 0.07 seconds, and the sleep to 39. An NVMe disk was never tested.
- Set the VM's clock again when the call was slow: it waits in line while the VM thaws, and brings an old time.
- After a VM is ended, the end of a file that was never flushed may be blank, as after a power cut.
- `memory.stat` of a VM that woke doesn't count the pages it hasn't changed: they belong to whoever read the image. Ask the VM what it holds.
- A VM's in-VM swapfile (`image/files/cswe-swap`) is invisible to the host: `PAGE_REPORTING` hands its pages back through the balloon, so the host's `memory.stat` never shows them. To log how much a sandbox has swapped, read it from the guest's `sync` or `reclaim` answer (`Swap`), not from the cgroup.
- `memory.reclaim` in a VM frees as much as it is asked for: when some of the file cache is locked or in use, it swaps out programs for the rest. So `vm.swappiness` is 0 while it runs (`reclaim` in `guest/src/serve/system.rs`).
- The network restarts for a moment when Ubuntu updates it, and Tailscale then closes its connections.
- Never put the data on a loop device: with sandboxes swapping on one, a server with 2.9 GB available and 12.8 GB of swap free stood still for good. The kernel's `kthreadd` waited for a swap write, and a loop device has no thread in reserve to do it (no `WQ_MEM_RECLAIM`), as dm-crypt has.
- Never take `MemAvailable` alone for the memory that is left (`availableMemory`). While the sandboxes, at their limit, swapped out 18 GB, it said 9 GB, and an idle one stayed awake: the kernel keeps gigabytes of their memory images in memory and swaps programs instead. So what is in swap counts as used while they wait for memory (`memory.pressure`), and only then: afterwards it can lie there for hours.
- Put no `MemoryMax` on `cswe-host`: the memory images it reads for the next wake count as its own.
- A large download through the proxy is as fast as its window allows: at 100 ms to the far server, 4 MB gave 32 MB/s, as without the proxy, and 256 KB gave 2.6. So the first 16 of a sandbox have 4 MB, and the rest 256 KB.
- An SSH channel has no deadlines, and its `Close` waits for the other side. Go's HTTP code needs both, so channels go through a pipe (`piped` in `host/tunnel.go`). The library also holds up to 2 MB of each channel that nobody reads, whatever window we ask for, and 100 MB when it comes in single bytes.
- Go's SSH library stands still for the whole connection, also after it closed, when nobody reads a channel's requests to the end, the connection's requests or the channels that the other side offers. `Session.Run` stops reading too early, so `tell` in `host/tunnel.go` does without it. And `Accept` gives up a channel for good when its write fails, so a write on a tunnel never does (`host/unread.go`).
- Over a tunnel, 25 ms away, uploads through HTTP/2 made 10 MB/s with a window of 256 KB, and 28 with 1 MB.
- To test `up.sh` on a machine that has a tunnel, close the tunnel first: both tell the same program where to go.
- The network card of a VM offers no checksum or segmentation offload, so its packets reach the server finished. Cloud Hypervisor refuses others then.
