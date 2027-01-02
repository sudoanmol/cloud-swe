# How a network secret reaches an API

The sandbox never gets your real key. Its environment variable holds a **placeholder**, such as `OPENAI_API_KEY=cloudswe_ph_OPENAI_API_KEY_3f9a…`. A **proxy** of ours puts the real key into each request after it has left the sandbox: [`tunnels/`](../tunnels/AGENTS.md), running beside the app server. Code that uses the key doesn't change.

```text
 inside the sandbox                the proxy, outside it                 the internet
 curl https://api.openai.com  -->  a rule for api.openai.com?       -->  api.openai.com
   Authorization:                  yes: set Authorization to             sees the real key
     Bearer cloudswe_ph_…          Bearer <the real key>
                                            ^
                 our server sets the rules -+  before a command, when something changed
```

## The steps

1. **You enter a key,** in Settings or on a card in the chat. From Settings it goes nowhere yet.
2. **The agent finds out where it goes** in the API's docs, and calls `request_network_secret` with the hosts and the header. You see the hosts and allow or decline them. A wrong host could give the key to a stranger; a wrong header only means the key isn't found, so the agent may correct that without asking. A subagent can't ask you: it says in its report what the key needs, and the agent that gave it the task asks.
3. **The server seals the value** in `state.db`, beside a placeholder made once and kept.
4. **Before each new command,** `syncSandbox` (`server/src/environments/sync.ts`) compares what the sandbox should hold with what it holds. It writes the variables and placeholders to a file the command reads as it starts, and sends the proxy the finished headers. Nothing changed means no call. The file is also written again after each start of the sandbox, which may have gone back to an older one. If it fails, the command still runs, with a warning. What failed may still have arrived, so until a call succeeds the server takes nothing for granted, and sends it again even when the key is as it was before.
5. **The proxy answers for a host with a rule** with a certificate of its own, sets the header and makes the real request. Other hosts are untouched. The sandbox is set up so that programs that keep their own certificate list trust the proxy's, Docker containers included.

The same sync runs every 2 minutes during a run, so a deleted key stops being sent. A key you change or delete in Settings reaches every sandbox at once. One that sleeps gets the change as it wakes. `specs/Variables.tla` checks the order of these steps.

## The format

| The API's docs ask for          | Header          | Format           |
| ------------------------------- | --------------- | ---------------- |
| `Authorization: Bearer sk-…`    | `Authorization` | `Bearer {key}`   |
| `x-api-key: sk-…`               | `x-api-key`     | `{key}`          |
| `Authorization: Basic dXNlcjo…` | `Authorization` | `Basic {base64}` |

The header must be one made for keys, and not for a proxy. Servers repeat others, such as `Origin`, in their answers, and an agent that was taken over could read the key there.

For the same reason nothing may follow a key in the first word, as in `{key} x`: a server reads that word of `Authorization` as the scheme, and some name a scheme they don't know in their error. A bare `{key}` is allowed, because APIs such as Linear's want it, so a host that repeats a lone word as the scheme can still show the key.

## Limits

- **7 hosts per environment,** and GitHub's three. Past that, the least important key becomes a variable.
- **One key per host and header,** at most 2,048 characters. Hosts are exact names. GitHub, the sandbox providers and package registries are refused: the URL of a sandbox's port there would hand the key back.
- **Only HTTPS on port 443.** Plain `http://` never gets the key.
- **A key in the URL or body, or a signed request** (AWS SigV4), needs a variable. The agent and the transcript can see a variable, so use a dev-only key there.
- **A program with a fixed certificate list** (Python `stripe`) needs its own setting pointed at `$SSL_CERT_FILE`.

**What it doesn't cover:** code in the sandbox can use the key on its hosts while the chat runs, and a host that repeats request headers gives it away. Allow only hosts you trust. The tunnel service beside the app server holds the finished headers only in memory, so the app server brings them each time it opens a tunnel and works them out anew when it has just restarted.
