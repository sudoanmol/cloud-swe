# cloud-swe

A personal coding agent you can run from anywhere. Each chat is an agent on a small server of your own, with a sandbox to itself, and you follow and steer it from a web app.

```mermaid
flowchart TD
    Client["Web app"]
    Server["Your server, one Bun process<br/>sign-in, API, one agent loop per chat"]
    Disk["SQLite and attached files<br/>chats, history, encrypted keys"]
    Models["Anthropic, Google, OpenAI or OpenCode"]
    Sandbox["A sandbox per chat<br/>at Boat or InstaBox (cloud VM)"]
    GitHub["GitHub"]

    Client -- "HTTPS and a live socket, over Tailscale only" --> Server
    Server --> Disk
    Server -- "model calls" --> Models
    Server -- "files and commands" --> Sandbox
    Sandbox -- "Git and gh; the token is added on the way out" --> GitHub
```

It is one person's server: one GitHub account can sign in, and every device signed in sees the same chats.

## Set it up

1. **A GitHub App,** at <https://github.com/settings/apps/new>, installed on the repositories agents may use.
   - Callback URL: `<APP_URL>/v1/auth/callback/github`. Leave "Request user authorization during installation" off, and the webhook off.
   - Repository permissions: Contents and Pull requests read and write. Add what else agents should reach with `gh`, such as Issues or Actions.
   - Nothing an agent does on GitHub asks you first. These permissions, the repositories you pick and your branch rules are the only limits, so put a ruleset on `main`.
2. **Somewhere to run sandboxes:** a [Boat](https://boat.dev) or [InstaBox](https://instabox.sh) account ([`deploy/README.md`](deploy/README.md#sandboxes-in-the-cloud)). The standalone self-hosted VM host lives in [`sudoanmol/sandbox-host`](https://github.com/sudoanmol/sandbox-host).
3. **The settings,** described in [`.env.example`](.env.example). Copy it to `.env` for a local server (`bun install`, then `bun run dev`), or follow [`deploy/README.md`](deploy/README.md) for a real one.
4. **A way to pay for models:** an API key of Anthropic, Google, OpenAI or OpenCode, from the settings or a client, or a ChatGPT plan, which a client signs in to ([how](protocol/README.md)).

Then open `<APP_URL>` on each device and sign in with GitHub. The web app can be added to the home screen or the dock.

To call the API yourself, sign in at `<APP_URL>/v1/auth/login?show=token` in a browser and use the token it shows as `Authorization: Bearer <token>`.

## Find your way

[`AGENTS.md`](AGENTS.md) says where everything is and which rules apply. [`docs/architecture.md`](docs/architecture.md) explains how it works, and [`docs/decisions.md`](docs/decisions.md) why. Open work is in the [Linear project](https://linear.app/anmol-hurkat/project/cloud-swe-50d5dc866033).
