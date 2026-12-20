FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git openssl && rm -rf /var/lib/apt/lists/*
# The GitHub CLI, from its own apt repository, as the E2B template installs it.
RUN curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg \
  && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list \
  && apt-get update && apt-get install -y --no-install-recommends gh && rm -rf /var/lib/apt/lists/*
# agent-browser on Playwright's Chromium, as the E2B template installs them, for the browser tests. Smaller than the
# template's: no headless shell (agent-browser runs the full Chromium headless), and only Chromium's own libraries from
# Playwright's list plus one font, without its Xvfb and CJK fonts. certutil is for the sandbox CA (egress-daemon.ts).
RUN apt-get update && apt-get install -y --no-install-recommends libasound2 libatk-bridge2.0-0 libatk1.0-0 \
    libatspi2.0-0 libcairo2 libcups2 libdbus-1-3 libdrm2 libgbm1 libglib2.0-0 libnspr4 libnss3 libpango-1.0-0 \
    libx11-6 libxcb1 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxkbcommon0 libxrandr2 fonts-liberation \
    libnss3-tools \
  && PLAYWRIGHT_BROWSERS_PATH=/opt/playwright npx -y playwright@1.66.1 install --no-shell chromium \
  && npm i -g agent-browser@0.45.1 && agent-browser --version \
  && ln -s "$(find /opt/playwright -path '*/chromium-*/chrome-linux*/chrome' -type f | head -1)" /usr/local/bin/chromium \
  && test -x /usr/local/bin/chromium \
  && printf 'export AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chromium\nexport AGENT_BROWSER_ARGS=--no-sandbox\n' > /etc/profile.d/agent-browser.sh \
  && rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache
# Bun installs packages and runs the scripts; Node stays as the base, for the server tests and the sandbox double.
COPY --from=oven/bun:1.5.0-debian@sha256:5093ee12bc622d7a9bff71ead39a6f248e68d4161646ed6a208daa9464464709 /usr/local/bin/bun /usr/local/bin/bun
# For the quick tunnel of bun run test --e2b --github.
COPY --from=cloudflare/cloudflared:2026.11.0@sha256:b94b96edf2c9c4360f8879c8580cfaa99077f19c849ec595ca2f711b27d4f344 /usr/local/bin/cloudflared /usr/local/bin/cloudflared
# The Revyl CLI at the E2B template's version, checked against its release checksums, for server/test/revyl.test.ts.
# The profile line quiets it as the template does: no update check, no telemetry helper.
ARG TARGETARCH
RUN case "$TARGETARCH" in \
    amd64) sum=0429675290294aa90e723b9256cf8a00a9f4dcab4ebf673affcd5e6a17f0617b ;; \
    arm64) sum=1929371c6ee973a881e1a6b94c6e10dabe38d642c77c211874b22746a7659feb ;; \
    *) echo "no Revyl CLI for $TARGETARCH" >&2; exit 1 ;; \
  esac \
  && curl -fsSL -o /usr/local/bin/revyl "https://github.com/RevylAI/revyl-cli/releases/download/v0.3.80/revyl-linux-$TARGETARCH" \
  && echo "$sum  /usr/local/bin/revyl" | sha256sum -c - \
  && chmod 755 /usr/local/bin/revyl \
  && echo 'export REVYL_NO_UPDATE_NOTIFIER=1 REVYL_TELEMETRY_DISABLED=1' > /etc/profile.d/revyl.sh
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY server/package.json ./server/package.json
COPY protocol/package.json ./protocol/package.json
RUN bun install --frozen-lockfile
COPY . .
ENV CI=true WRANGLER_SEND_METRICS=false
CMD ["bun", "run", "test:inside"]
