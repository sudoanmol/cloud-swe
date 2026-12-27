// Builds the `cloud-swe` E2B template that sessions run in. Rerun it after changing this recipe or the files in
// e2b-template/. Given another name, it builds that one instead, to try a change without touching live sessions.

import { copyFile } from 'node:fs/promises';
import { join } from 'node:path';

import { $ } from 'bun';
import { defaultBuildLogger, Template } from 'e2b';

const name = process.argv[2] ?? 'cloud-swe';

// The program that runs the agent's commands. The template takes files only from this folder, so Git ignores the copy.
const commandProgram = await $`${join(import.meta.dirname, '../../sandbox-host/guest/build.sh')}`.text();
await copyFile(commandProgram.trim(), join(import.meta.dirname, 'e2b-template/cswe-exec'));

const template = Template({ fileContextPath: import.meta.dirname })
  .fromUbuntuImage('24.04')
  .setUser('root')
  .runCmd(
    // The git-core PPA has Git 2.54+, whose config-defined hooks keep the co-author line in repos that use husky.
    'apt-get update -qq && apt-get install -y -qq software-properties-common && add-apt-repository -y ppa:git-core/ppa && apt-get update -qq && apt-get install -y -qq git curl ca-certificates build-essential python3 python3-pip unzip jq libnss3-tools ripgrep postgresql redis-server',
  )
  // The GitHub CLI, from its own apt repository: sessions use `gh` for everything on GitHub.
  .runCmd(
    'curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg && echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" > /etc/apt/sources.list.d/github-cli.list && apt-get update -qq && apt-get install -y -qq gh',
  )
  .runCmd(
    'curl -fsSL https://deb.nodesource.com/setup_24.x | bash - && apt-get install -y -qq nodejs && npm i -g pnpm@11.22.0',
  )
  // Diverted, so an upgrade of Docker's package replaces the real runc and never our wrapper.
  .runCmd(
    "curl -fsSL https://get.docker.com | sh && usermod -aG docker user && dpkg-divert --add --rename --divert /usr/bin/runc.real /usr/bin/runc && echo 'ca_certificate = /dev/sandbox-ca.crt' > /etc/sandbox-wgetrc",
  )
  .copy('e2b-template/cswe-exec', '/usr/local/bin/cswe-exec', { mode: 0o755 })
  .copy('e2b-template/runc', '/usr/bin/runc', { mode: 0o755 })
  .copy('e2b-template/sandbox-ca.sh', '/etc/profile.d/sandbox-ca.sh', { mode: 0o644 })
  // setEnvs reaches only this build, so commands get the path from a profile file. A project's own Playwright version adds
  // its browser to the same folder.
  .runCmd(
    "echo 'export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright' > /etc/profile.d/playwright.sh && . /etc/profile.d/playwright.sh && npx -y playwright@latest install --with-deps chromium && chown -R user:user /opt/playwright",
  )
  // For the agent to check a page it changed. It finds Playwright's Chromium by itself. The VM is the boundary, so Chromium
  // needs no sandbox of its own, which not every kernel lets an ordinary user start.
  .runCmd(
    "npm i -g agent-browser@0.45.1 && echo 'export AGENT_BROWSER_ARGS=--no-sandbox' > /etc/profile.d/agent-browser.sh",
  )
  // E2B's image has no certificate at the path Postgres expects, so it won't start with SSL on (found live).
  .runCmd(
    `sed -i "s/^ssl = on/ssl = off/" /etc/postgresql/*/main/postgresql.conf; systemctl disable postgresql redis-server docker 2>/dev/null; true`,
  )
  .setWorkdir('/home/user')
  // Commands and files default to this user, so it must come last; root otherwise.
  .setUser('user');

await Template.build(template, name, {
  cpuCount: 4,
  memoryMB: 8192,
  onBuildLogs: defaultBuildLogger(),
});
