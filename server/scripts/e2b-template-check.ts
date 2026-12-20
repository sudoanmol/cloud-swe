/**
 * Path: server/scripts/e2b-template-check.ts
 * Used by: server/package.json (bun run --cwd server e2b:template:check).
 * Purpose: Starts one billed sandbox from the `cloud-swe` template, uses every installed tool the way an agent command would, prints a line per tool and deletes the sandbox. Run it after rebuilding the template.
 */

import { CommandExitError, Sandbox } from 'e2b';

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

try {
  const result = await runChecks();
  process.stdout.write(result.stdout + result.stderr);
  process.exitCode = result.exitCode;
} finally {
  await sandbox.kill();
}
