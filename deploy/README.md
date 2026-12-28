# Running the server

How to deploy the server to a machine of your own, back it up and bring it back. How it starts and stops: [`architecture.md`](../docs/architecture.md#starting-and-stopping).

**You need** a Linux machine with systemd that you reach over SSH and that lets you use `sudo` without a password, with `curl`, `python3` and `restic` 0.17 or later installed (`apt install curl python3 restic`, on Debian 13 or Ubuntu 25.04 and newer), on a [Tailscale](https://tailscale.com) network that has HTTPS certificates turned on. Every device you use it from joins the same network. Below, `my-server` stands for the machine's SSH name.

## Deploy

```sh
deploy/deploy.sh my-server          # HEAD, which must be committed
deploy/deploy.sh my-server 1a2b3c4  # any commit, such as the one before a bad deploy
```

It builds the web app on your machine, which needs Bun, sends it with the commit to `/opt/cloud-swe/releases/<commit>`, installs the Bun version from `.bun-version` and the locked dependencies, restarts the service and waits until it answers. The three newest releases stay. Chats that were running go on after the restart. A database never goes back to an older layout: after a deploy with a new migration, an older commit refuses to start. So does one that doesn't know the `WORKSPACE_BACKEND` in the settings, so change that first. Run a [backup](#backups) before such a deploy. A server that can't read its database leaves it as it is and stops, and the deploy ends with its log and "does not answer".

That answer says nothing about sandboxes. So before a deploy that changes how they are made or reached, run the [live tests](../server/AGENTS.md#test-flags) of the provider in use, and after it have a new chat clone a repository.

The first run stops before starting anything, because the settings below don't exist yet. Create them, then deploy again.

- **Address:** `https://<machine>.<tailnet>.ts.net:8787`, for the web app and the API, on the tailnet only. Funnel can't make this port public. Any device there can open the page, and only your GitHub account gets further.
- **Log:** `deploy/logs.sh my-server` shows the last hour, and more with its options.
- **Stop, start:** `ssh my-server sudo systemctl stop cloud-swe`, then `start`

## Settings

Two files on the server, owned by root with mode 600. systemd reads them; the service's user can't.

| File                        | Holds                                                                                                                                                                                                                                                             |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/etc/cloud-swe.env`        | The settings described in [`.env.example`](../.env.example), without `DATA_DIR`. `APP_URL` is the address above                                                                                                                                                   |
| `/etc/cloud-swe-backup.env` | `RESTIC_REPOSITORY` (for Cloudflare R2, `s3:https://<account ID>.r2.cloudflarestorage.com/<private bucket>`), `RESTIC_PASSWORD`, and the `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` of a token for that bucket alone. Without this file nothing is backed up |

`MASTER_KEY` and `RESTIC_PASSWORD` are in no backup, so keep a copy of both in a password manager. After a change, restart: `ssh my-server sudo systemctl restart cloud-swe`. The GitHub App needs `<APP_URL>/v1/auth/callback/github` on its list of callback URLs.

## Sandboxes in the cloud

Put a provider's key into the settings, set `WORKSPACE_BACKEND` to the provider, and deploy. With keys of both, each chat stays where its sandbox was made.

**Boat:** `BOAT_API_KEY`, from [boat.dev](https://boat.dev). The key needs to create, read, change, stop, resume and delete sandboxes, run commands in them, set up SSH, change network rules, and read and save snapshots; leave billing and new keys out. It must be allowed to delete every sandbox of the account (`sandbox.delete`), not only those it made (`sandbox.delete-own`): a key lives for a year at most, also a rotated one, and the next one must be able to delete what this one made. On a new account, only the $500 plan can close a sandbox to everybody but this server, and the server asks for that every time. `boat billing extra-starts fail` makes sure that a start past the plan's limit fails instead of being paid from the wallet.

**InstaBox:** `INSTABOX_API_KEY`, from [instabox.sh](https://instabox.sh), with the scopes `machines:write`, `machines:delete`, `images:write` and `images:delete`. A sandbox there gets none of the secrets, logins and variables kept in the account. The server asks for the plan and what is left of it, so a change of the plan needs no setting. The free plan allows one machine: no second chat's sandbox and no subagent's own, and a deploy can save the snapshot only while there is none.

The deploy then needs Go and [rustup](https://rustup.rs) on your machine, and does this too:

- It runs `cloud-swe-tunnels`, a service that holds the tunnels to the sandboxes and adds the secret headers. A deploy restarts it only when it has changed. Its log is part of `deploy/logs.sh`.
- It makes that service's keys once, in `/var/lib/cloud-swe-tunnels`. The backup has them. On a new machine there are new ones until you restore those, and a sandbox made before then can't use its network secrets.
- It saves the snapshot that sandboxes start from at each provider, `BOAT_SNAPSHOT` or `INSTABOX_SNAPSHOT`, whenever something in it has changed, or its name or the key. That takes a start and some minutes. If it fails, the server and the tunnels stay as they were. To have it made again, for a newer image of the provider's, delete `/opt/cloud-swe/boat-snapshot` or `instabox-snapshot` and deploy.

Two servers on one account need a snapshot name each. A local server, on a Mac or Linux, can be one of them: [`scripts/dev-boat.sh`](../scripts/dev-boat.sh) runs the service and saves the snapshot.

## Your own skills

`deploy/skills.sh my-server` copies the skills in `~/.agents/skills` to the server, where every chat can use them. Run it again after a change: it also removes what you removed. `--exclude <name>` leaves one out. A skill is a folder with a `SKILL.md`; anything else there is skipped.

Agents can read these files, so keep no secret in them.

## MCP servers

From a Mac on the tailnet:

```sh
deploy/mcp.sh https://<machine>.<tailnet>.ts.net:8787 add linear     # also test, remove
deploy/mcp.sh https://<machine>.<tailnet>.ts.net:8787 list
```

`add` asks for the address and a key. Without a key, it opens the provider's sign-in page if the MCP server wants one. A provider that takes no new clients by itself needs a key. The first use opens the server's own sign-in, and its token stays in the Keychain.

The address must be on the internet or on the machine itself: `cloud-swe.service` blocks private networks and the tailnet. A program that speaks MCP over its input and output needs a bridge to HTTP on the machine.

## Backups

`cloud-swe-backup.timer` runs `backup.py` every hour. It copies the database while the server runs, and sends the copy, the files of the chats and the keys of the tunnels to an encrypted restic repository. It keeps 48 hourly, 30 daily and 12 weekly backups, so a deleted chat is gone from the last of them after 12 weeks.

- **Did it run?** `ssh my-server systemctl list-timers cloud-swe-backup.timer` and `ssh my-server sudo journalctl -u cloud-swe-backup -n 20`
- **Run one now:** `ssh my-server sudo systemctl start cloud-swe-backup`

### Restore

On the server, as root (`sudo bash`). On a new machine, deploy to it first. That starts an empty server whose own backups go to the same repository, so take the ID of the backup you want from the list rather than `latest`:

```sh
systemctl stop cloud-swe cloud-swe-backup.timer cloud-swe-backup
set -a; . /etc/cloud-swe-backup.env; set +a
restic snapshots
restic restore <ID> --target /root/restored

mv /var/lib/cloud-swe /var/lib/cloud-swe.before
mv /root/restored/var/cache/cloud-swe-backup/data /var/lib/cloud-swe
mv /root/restored/var/lib/cloud-swe/attachments /var/lib/cloud-swe/
chown -R cloud-swe:cloud-swe /var/lib/cloud-swe
systemctl start cloud-swe cloud-swe-backup.timer
```

On a server with sandboxes in the cloud, give it back the keys of the tunnels too. Then deploy again, which saves a snapshot that trusts them:

```sh
keys=/var/lib/cloud-swe-tunnels from=/root/restored/run/credentials/cloud-swe-backup.service
install -m 600 $from/tunnels-ca-key.pem $keys/ca/key.pem
install -m 600 $from/tunnels-ca-ca.crt $keys/ca/ca.crt
install -m 600 $from/tunnels-ssh.key $keys/ssh.key
chown -R cloud-swe-tunnels: $keys
systemctl restart cloud-swe-tunnels
```

Your own skills aren't in the backup: run `deploy/skills.sh` again.

A backup with a `sessions` folder beside its `state.db` has an older layout, which this server refuses. Deploy the last commit before pull request #65 was merged, and restore it there.

With another `MASTER_KEY` than the one the backup was made under, the chats are all there, but every model key, environment and MCP server has to be entered again.

## A lost device

Remove it from the tailnet first, in Tailscale's admin console: without the tailnet its sign-in reaches nothing. Then sign every device out, as root on the server:

```sh
systemctl stop cloud-swe
sudo -u cloud-swe python3 -c 'import sqlite3; db = sqlite3.connect("/var/lib/cloud-swe/state.db"); db.execute("DELETE FROM auth_sessions"); db.commit()'
systemctl start cloud-swe
```
