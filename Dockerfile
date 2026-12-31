# Fetches the pinned static sandbox-exec binary for the processor of this machine (sudoanmol/sandbox-host).
FROM debian:bookworm-slim AS sandbox-exec
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl && rm -rf /var/lib/apt/lists/*
COPY deploy/sandbox-exec.sh /tmp/sandbox-exec.sh
RUN bash /tmp/sandbox-exec.sh "$(uname -m)" /usr/local/bin/sandbox-exec && rm /tmp/sandbox-exec.sh

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git openssl ripgrep && rm -rf /var/lib/apt/lists/*
# The GitHub CLI, from its own apt repository, as our own image installs it.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh && rm -rf /var/lib/apt/lists/*
# The sandbox double can't become root, and what runs in it needs no more than its own user may do.
RUN printf '#!/bin/sh\nexec "$@"\n' > /usr/local/bin/sudo && chmod +x /usr/local/bin/sudo
# Bun installs packages and runs the tests; Node stays as the base, for the sandbox double.
COPY --from=oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 /usr/local/bin/bun /usr/local/bin/bun
COPY --from=sandbox-exec /usr/local/bin/sandbox-exec /usr/local/bin/sandbox-exec
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY server/package.json ./server/package.json
COPY protocol/package.json ./protocol/package.json
COPY web/package.json ./web/package.json
RUN bun install --frozen-lockfile
COPY . .
ENV CI=true
CMD ["bun", "run", "test:inside"]
