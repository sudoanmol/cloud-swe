/**
 * Path: server/scripts/e2b-template-check.ts
 * Used by: server/package.json (bun run --cwd server e2b:template:check).
 * Purpose: Starts one billed sandbox from the `cloud-swe` template, uses every installed tool the way an agent command would, prints a line per tool and deletes the sandbox. Run it after rebuilding the template.
 */

import { CommandExitError, Sandbox } from 'e2b';

import { EGRESS_DAEMON, EGRESS_PATHS, SETUP_SCRIPT } from '../src/sandbox/egress-daemon.ts';
import { quote } from '../src/shell.ts';

// Each check passes when its command exits 0; its last output line is printed. A language's check builds and runs a
// program, since a compiler on `PATH` that can't find its linker or its standard library still prints a version.
const CHECKS = String.raw`
fail=0
check() {
  name=$1; shift
  if out=$("$@" 2>&1); then echo "ok    $name: $(echo "$out" | tail -1)"
  else echo "FAIL  $name: $(echo "$out" | tail -3)"; fail=1; fi
}
in_tmp() { cd "$(mktemp -d)" && sh -c "$1"; }

check git git --version
check gh sh -c 'gh --version | head -1'
check node node --version
check pnpm pnpm --version
check python python3 --version
check uv uv run -q --with httpx python -c 'import httpx; print("uv ran a script with httpx", httpx.__version__)'
check bun in_tmp 'echo "const n: number = 6 * 7; console.log(\"bun ran TypeScript:\", n)" > t.ts && bun run t.ts'
check go in_tmp 'go mod init check >/dev/null 2>&1 && printf "package main\nfunc main() { println(\"go built and ran\") }\n" > main.go && go run . && go version'
check go-install sh -c 'go install golang.org/x/example/hello@latest && command -v hello'
check rust in_tmp 'cargo new -q r && cd r && cargo run -q && rustc --version'
check rustfmt-clippy sh -c 'rustfmt --version && cargo clippy --version'
check java in_tmp 'printf "public class H { public static void main(String[] a) { System.out.println(\"java compiled and ran, \" + Runtime.version()); } }\n" > H.java && javac H.java && java H'
check docker docker --version
check postgres psql --version
check redis redis-server --version
check ripgrep sh -c 'rg --version | head -1'
check jq jq --version
check revyl sh -c 'test "$REVYL_NO_UPDATE_NOTIFIER$REVYL_TELEMETRY_DISABLED" = 11 && revyl version'
check chromium sh -c 'ls "$PLAYWRIGHT_BROWSERS_PATH" | grep -m1 chromium'
check agent-browser in_tmp 'agent-browser open "data:text/html,<title>Check</title><p id=p>agent-browser read the page</p>" >/dev/null && agent-browser get text "#p" && agent-browser screenshot shot.png >/dev/null && test -s shot.png && agent-browser close >/dev/null'
check disk-free sh -c 'df -BM --output=avail / | tail -1'
exit $fail
`;

const sandbox = await Sandbox.create('cloud-swe', { timeoutMs: 10 * 60_000, metadata: { purpose: 'template-check' } });

// A login shell as `user`, as `server/src/sandbox/runner.ts` starts an agent's command. A failed check exits 1.
async function runChecks() {
  await sandbox.files.write('/home/user/template-check.sh', CHECKS, { user: 'user' });

  try {
    return await sandbox.commands.run('bash -l /home/user/template-check.sh', { user: 'user', timeoutMs: 8 * 60_000 });
  } catch (error) {
    if (error instanceof CommandExitError) return error;
    throw error;
  }
}

// The sandbox CA reaches Chromium: the real egress setup runs as root, its CA signs a page on a made-up host, and
// agent-browser opens it as `user` in one command and reads it in the next, so its browser must outlive a command.
const CA_PAGE = String.raw`
cd /tmp/browser-check
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -keyout leaf.key -subj /CN=browser-check.test -out leaf.csr 2>/dev/null
printf 'subjectAltName=DNS:browser-check.test\nextendedKeyUsage=serverAuth\n' > leaf.ext
openssl x509 -req -in leaf.csr -CA /etc/cloud-swe/ca.crt -CAkey /etc/cloud-swe/ca.key -CAcreateserial -days 1 -extfile leaf.ext -out leaf.crt 2>/dev/null
chmod 755 . && chmod 644 leaf.key leaf.crt
echo '127.0.0.1 browser-check.test' >> /etc/hosts
`;

const SERVE = String.raw`setsid nohup node -e "require('node:https').createServer({ key: require('node:fs').readFileSync('/tmp/browser-check/leaf.key'), cert: require('node:fs').readFileSync('/tmp/browser-check/leaf.crt') }, (q, r) => r.end('<title>CA check</title><p>trusted by Chromium</p>')).listen(8443)" >/dev/null 2>&1 &`;

async function browserTrust() {
  const root = { user: 'root' as const, timeoutMs: 60_000 };

  const asUser = (command: string) =>
    sandbox.commands.run(`bash -lc ${quote(command)}`, { user: 'user', timeoutMs: 120_000 });

  try {
    await sandbox.files.write('/tmp/browser-check/setup.sh', SETUP_SCRIPT, { user: 'root' });
    await sandbox.files.write(EGRESS_PATHS.nextDaemon, EGRESS_DAEMON, { user: 'root' });
    await sandbox.commands.run(`bash /tmp/browser-check/setup.sh template-check`, root);
    await sandbox.commands.run(CA_PAGE, root);
    await asUser(SERVE);
    await asUser(
      'until curl -s -o /dev/null https://browser-check.test:8443/; do sleep 0.2; done; agent-browser open https://browser-check.test:8443/',
    );
    const read = await asUser('agent-browser get text p && agent-browser close >/dev/null');

    return `ok    browser-trust: ${read.stdout.trim()}\n`;
  } catch (error) {
    process.exitCode = 1;
    const out = error instanceof CommandExitError ? `${error.stdout}${error.stderr}` : String(error);

    return `FAIL  browser-trust: ${out.trim().split('\n').slice(-3).join(' | ')}\n`;
  }
}

try {
  const result = await runChecks();
  process.stdout.write(result.stdout + result.stderr);
  process.exitCode = result.exitCode;
  process.stdout.write(await browserTrust());
} finally {
  await sandbox.kill();
}
