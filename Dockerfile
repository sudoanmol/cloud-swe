# The program that runs the agent's commands in a sandbox, built for the processor of this machine.
FROM rust:1.100.1-slim@sha256:ad7ede69a91f2774ba938f9beeb7971568f056854f269b7be7b27cfb4d72062e AS cswe-exec
WORKDIR /src
COPY sandbox-host/guest .
RUN target="$(uname -m)-unknown-linux-musl" && rustup target add "$target" \
  && cargo build --release --locked --target "$target" \
  && mv "target/$target/release/cswe-exec" /usr/local/bin/ && rm -r target

FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git openssl python3-minimal ripgrep zstd && rm -rf /var/lib/apt/lists/*
# The GitHub CLI, from its own apt repository, as the E2B template installs it.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh && rm -rf /var/lib/apt/lists/*
# The sandbox double can't become root, and what runs in it needs no more than its own user may do.
RUN printf '#!/bin/sh\nexec "$@"\n' > /usr/local/bin/sudo && chmod +x /usr/local/bin/sudo
# Bun installs packages and runs the tests; Node stays as the base, for the sandbox double, as on E2B.
COPY --from=oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 /usr/local/bin/bun /usr/local/bin/bun
COPY --from=cswe-exec /usr/local/bin/cswe-exec /usr/local/bin/cswe-exec
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY server/package.json ./server/package.json
COPY protocol/package.json ./protocol/package.json
RUN bun install --frozen-lockfile
COPY . .
ENV CI=true
CMD ["bun", "run", "test:inside"]
