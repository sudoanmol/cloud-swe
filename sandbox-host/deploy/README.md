# Running a sandbox server

How to turn an empty machine into a server that runs sandboxes, and how to look after it. How it works: [`AGENTS.md`](../AGENTS.md).

**You need**

- A physical x86-64 machine with **Ubuntu 24.04** and one of its two standard kernels (`linux-generic` or `linux-generic-hwe-24.04`), up to date, 32 GB of memory or more, and a **second disk with nothing on it**. It must be an SSD: before a sandbox sleeps, what the server swapped out of it is read back in small pieces. A disk that did 2,200 of those a second was too slow for a sandbox with 2 GB in swap, which then stays awake. An empty partition of the only disk works too, but not a file on it: out of memory, the server can then freeze, so the installer refuses one. Many providers put Ubuntu on both disks as a mirror (software RAID) unless you change the layout in their installer: put it on the first disk only. The sandboxes' disk on a mirror is untested. A virtual machine works only where the provider allows VMs inside it: `ls /dev/kvm` must find something. Rent by the hour to try it; a monthly plan costs a month at least.
- SSH to it as a user that may use `sudo` without a password. Below, `my-sandboxes` stands for its SSH name.
- A [Tailscale](https://tailscale.com) network with HTTPS certificates turned on.
- On your own machine: this repository, Go 1.26 or later, and Rust with `rustup`.

## Set it up

**1. Give it no way into your network.** Agents run any code there, so nothing on it may start a connection to your other machines. In Tailscale's access controls, add a tag, and let only your own devices reach others:

```json
"tagOwners": { "tag:sandbox": ["autogroup:admin"] },
"acls": [{ "action": "accept", "src": ["autogroup:member"], "dst": ["*:*"] }]
```

A device with a tag isn't a member, so it can be reached and reaches nobody. The machine the app server runs on must be yours, or have a rule of its own.

**2. Join the network.** Open the link that the second command prints.

```sh
ssh my-sandboxes 'curl -fsSL https://tailscale.com/install.sh | sh'
ssh my-sandboxes sudo tailscale up --advertise-tags=tag:sandbox
```

**3. Close it to the internet.** The firewall refuses every connection from outside but Tailscale's. Reach the machine by its Tailscale name from now on, or allow SSH from anywhere:

```sh
ssh my-sandboxes "sudo install -d -m 700 /etc/cswe/firewall.d && echo 'tcp dport 22 accept' | sudo tee /etc/cswe/firewall.d/ssh.nft"
```

**4. Install.** Name the empty disk (`lsblk` lists them), and pipe in its key. The key is made from the app server's `MASTER_KEY`, so run the first command where that is set. It takes about 10 minutes, most of them for the sandbox image.

```sh
MASTER_KEY=… bun server/scripts/sandbox-disk-key.ts | sandbox-host/deploy/deploy.sh my-sandboxes /dev/<disk>
```

It refuses a disk that holds anything. The disk is encrypted, and its key is nowhere on the machine.

**5. Tell the app server.** Its settings:

| Setting              | Value                                                                   |
| -------------------- | ----------------------------------------------------------------------- |
| `WORKSPACE_BACKEND`  | `vm`                                                                    |
| `SANDBOX_HOST_URL`   | `https://<machine>.<tailnet>.ts.net:7070`                               |
| `SANDBOX_HOST_TOKEN` | What `ssh my-sandboxes sudo cat /etc/cswe/token` prints. It is a secret |

**6. Test it,** before it holds anybody's sandboxes: `bun run test --vm`, with `SANDBOX_HOST_URL`, `SANDBOX_HOST_TOKEN` and `SANDBOX_HOST_DISK_KEY` (what step 4 pipes in) in the environment. Add `SANDBOX_HOST_SSH=my-sandboxes`, and it also uses up the server's memory while sandboxes work.

## Day to day

- **Update:** `sandbox-host/deploy/deploy.sh my-sandboxes`. It installs the checkout. Running sandboxes go on. A new image is for new sandboxes only. If the new version doesn't start, check out the commit before it and deploy that.
- **Log:** `deploy/logs.sh my-server my-sandboxes` shows the last hour of both servers, and more with its options. It is kept until it takes 500 MB.
- **Before you delete the server,** save its log, which goes with it: `deploy/logs.sh --save <folder> my-server my-sandboxes`
- **Memory, disk and sandboxes:** `GET /v1/health` with the token.
- **A reboot** puts every sandbox to sleep first. After it the disk is locked until the app server's next call brings the key, so nobody has to do anything.
- **Security updates** install themselves at 09:30 UTC. One that needs a reboot gets it between 10:00 and 13:00 UTC, as soon as nothing works, and after three days also while something does. The disk's free space is erased on Mondays at 09:00 UTC. To change the hours, edit `cswe-reboot.timer` and the two timers in `install.sh`.
- **Sandboxes are in no backup.** What isn't pushed is gone when the disk is.

### Settings

Write them as `OPTIONS="…"` in `/etc/cswe/host.env`, then `sudo systemctl restart cswe-host`. Running sandboxes go on.

| Option           | Does                                                                                                        | Without it |
| ---------------- | ----------------------------------------------------------------------------------------------------------- | ---------- |
| `-count-mb 8192` | Expects a sandbox to use this much memory in its first minutes. More lets fewer start soon after each other | 3072       |

Two files beside it are read by the installer: `/etc/cswe/mirror` names an Ubuntu mirror nearby, when the usual one is slow, and `/etc/cswe/firewall.d/*.nft` holds rules of your own for connections to the machine.

## Known limits

- All sandboxes together may use the server's memory but 4 GB, which stays for its own programs (deploy again after you add memory). Beyond that they swap among themselves, up to 16 GB, and get slow. When that is full too, one of them loses its running programs, an idle one first.
- If the machine dies, no chat can run commands, and work that wasn't pushed is gone.
- Sandboxes that are awake can fill the disk to the last byte. Then what runs in them can't write any more. Deleting one still works, and is the way out.
- Only the app server that made a sandbox deletes it once nobody has used it for long. If that app server's database is lost, its sandboxes stay until the disk is nearly full, or you delete them.
- What a deleted sandbox held stays on the disk, encrypted, until the disk is erased, once a week. Pieces under 1 MB stay until something is written over them. The key is never stored on the machine, but whoever is root on it while it runs can read them.
- After an update of the machine's kernel, sleeping sandboxes keep their files and lose the programs that ran.
- A key that belongs in an address or a body, a signed request, and a program that accepts only one fixed certificate can't use a network secret.
- A service that the agent set to start with the sandbox also starts in a copy of it.
