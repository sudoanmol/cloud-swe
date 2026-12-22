/**
 * Path: server/scripts/e2b-template.ts
 * Used by: server/package.json (bun run --cwd server e2b:template).
 * Purpose: Builds the `cloud-swe` E2B template that sessions run in. Rerun it after changing this recipe.
 */

import { defaultBuildLogger, Template } from 'e2b';

const template = Template()
  .fromUbuntuImage('24.04')
  .setUser('root')
  .runCmd(
    // The git-core PPA has Git 2.54+, whose config-defined hooks keep the co-author line in repos that use husky.
    'apt-get update -qq && apt-get install -y -qq software-properties-common && add-apt-repository -y ppa:git-core/ppa && apt-get update -qq && apt-get install -y -qq git curl ca-certificates build-essential python3 python3-pip unzip jq ripgrep postgresql redis-server default-jdk-headless',
  )
  // The GitHub CLI, from its own apt repository: sessions use `gh` for everything on GitHub.
  .runCmd(
    'curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list && apt-get update -qq && apt-get install -y -qq gh',
  )
  .runCmd(
    'curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y -qq nodejs && npm i -g pnpm@11.22.0',
  )
  // uv and Bun, each one binary in /usr/local/bin, so every user has them without a shell profile.
  .runCmd('curl -LsSf https://astral.sh/uv/install.sh | env UV_UNMANAGED_INSTALL=/usr/local/bin sh')
  .runCmd('curl -fsSL https://bun.com/install | env BUN_INSTALL=/usr/local bash')
  // The Revyl CLI, for checking iOS work on a cloud simulator: the version `server/src/prompts/revyl.md` was checked
  // against, by checksum, as in the Dockerfile. The profile line turns off its daily update check against github.com and
  // its telemetry helper, a background process that outlives each command.
  .runCmd(
    `curl -fsSL -o /usr/local/bin/revyl https://github.com/RevylAI/revyl-cli/releases/download/v0.3.80/revyl-linux-amd64 && echo '0429675290294aa90e723b9256cf8a00a9f4dcab4ebf673affcd5e6a17f0617b  /usr/local/bin/revyl' | sha256sum -c - && chmod 755 /usr/local/bin/revyl && echo 'export REVYL_NO_UPDATE_NOTIFIER=1 REVYL_TELEMETRY_DISABLED=1' > /etc/profile.d/revyl.sh`,
  )
  // The newest Go, where its own instructions put it. Commands run in a login shell, which reads /etc/profile.d.
  .runCmd(
    `curl -fsSL "https://go.dev/dl/$(curl -fsSL 'https://go.dev/VERSION?m=text' | head -1).linux-amd64.tar.gz" | tar -C /usr/local -xz && echo 'export PATH="$PATH:/usr/local/go/bin:$HOME/go/bin"' > /etc/profile.d/go.sh`,
  )
  // Rust belongs to the user who runs commands, so `cargo install` and the registry cache can write to it.
  .runCmd('curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal --component rustfmt,clippy', {
    user: 'user',
  })
  .runCmd('curl -fsSL https://get.docker.com | sh && usermod -aG docker user')
  // `setEnvs` reaches the build's commands only, not a running sandbox's (found live, 2026-12-19): without the
  // profile line Playwright looks in ~/.cache and says Chromium isn't installed.
  .setEnvs({ PLAYWRIGHT_BROWSERS_PATH: '/opt/playwright' })
  .runCmd(
    `npx -y playwright@latest install --with-deps chromium && chmod -R a+rX /opt/playwright && echo 'export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright' > /etc/profile.d/playwright.sh`,
  )
  // agent-browser, so the agent can check a page it changed. It drives the Chromium above through a stable path rather
  // than downloading a second one, at the version the system prompt's commands were checked against, as in the
  // Dockerfile. --no-sandbox as Playwright launches it: the VM is the boundary. certutil lets each
  // login shell add the sandbox CA to Chromium's NSS database (egress-daemon.ts).
  .runCmd(
    `apt-get install -y -qq libnss3-tools && npm i -g agent-browser@0.45.1 && agent-browser --version && ln -sf "$(find /opt/playwright -path '*/chromium-*/chrome-linux*/chrome' -type f | head -1)" /usr/local/bin/chromium && test -x /usr/local/bin/chromium && printf 'export AGENT_BROWSER_EXECUTABLE_PATH=/usr/local/bin/chromium\\nexport AGENT_BROWSER_ARGS=--no-sandbox\\n' > /etc/profile.d/agent-browser.sh`,
  )
  // E2B's image has no certificate at the path Postgres expects, so it won't start with SSL on (found live).
  .runCmd(
    `sed -i "s/^ssl = on/ssl = off/" /etc/postgresql/*/main/postgresql.conf; systemctl disable postgresql redis-server docker 2>/dev/null; true`,
  )
  .setWorkdir('/home/user')
  // Commands and files default to this user, so it must come last; root otherwise.
  .setUser('user');

await Template.build(template, 'cloud-swe', {
  cpuCount: 4,
  memoryMB: 8192,
  onBuildLogs: defaultBuildLogger(),
});
