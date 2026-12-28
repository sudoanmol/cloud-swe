#!/usr/bin/env bash
# Checks `tunnels-guest up` and `sandbox-exec serve` on a real machine: which connections go into the tunnel, and which
# don't. It changes the machine's firewall and leaves a program running, so run it only on one that is thrown away, as root:
#   up.sh <tunnels-guest> <sandbox-exec>
set -euo pipefail

install -m 755 "$1" /usr/local/bin/tunnels-guest
install -m 755 "$2" /usr/local/bin/sandbox-exec
id user >/dev/null 2>&1 || useradd --create-home --shell /bin/bash user
work=$(mktemp -d)
cd "$work"
failed=0
check() { # check <what> <wanted> <got>
  if [[ $3 == "$2" ]]; then echo "ok: $1"; else echo "FAILED: $1: '$3', not '$2'" && failed=1; fi
}

# Stands in for the tunnel: whatever comes in at the port is answered with the port's own name.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1 -subj /CN=key.test -keyout key -out crt 2>/dev/null
tunnel() {
  mkdir -p "$1" && echo "tunnel $1" >"$1/name"
  (cd "$1" && exec openssl s_server -accept "127.0.0.1:$1" -cert ../crt -key ../key -WWW -quiet 2>/dev/null) &
}
trap 'kill $(jobs -p) 2>/dev/null' EXIT
tunnel 61101
tunnel 61102
up() { printf '{"port":%s,"hosts":[%s]}\n' "$1" "$2" | tunnels-guest up >/dev/null; }
# Nobody has this address, so an answer means that the connection was turned.
in_slice() { systemd-run --quiet --pipe --wait --collect --slice="$1" timeout 8 curl -sSk --connect-timeout 5 "${@:2}" || true; }
key=(--resolve 'key.test:443:192.0.2.1' https://key.test/name)
agents=user-test.slice

check 'nothing is turned before' '' "$(in_slice "$agents" "${key[@]}" 2>/dev/null)"
[[ ! -e /run/cswe/exec ]] || check 'the helper before' none there

began=$(date +%s%N)
up 61101 '"key.test"'
echo "up took $((($(date +%s%N) - began) / 1000000)) ms"
check 'the agent reaches a host with a key' 'tunnel 61101' "$(in_slice "$agents" "${key[@]}")"
check 'a service of the system does not' '' "$(in_slice system.slice "${key[@]}" 2>/dev/null)"
check 'the agent reaches others as before' 200 "$(systemd-run --quiet --pipe --wait --collect --slice="$agents" curl -sS -o /dev/null -w '%{http_code}' https://github.com/)"
# Without a route, the kernel refuses the connection before the firewall sees it.
if ip -6 route get 2001:db8::1 >/dev/null 2>&1; then
  check 'others by an IPv6 address where nobody is' 200 "$(systemd-run --quiet --pipe --wait --collect --slice="$agents" curl -sS -o /dev/null -w '%{http_code}' --resolve 'github.com:443:[2001:db8::1]' https://github.com/)"
fi
if command -v docker >/dev/null; then
  image=curlimages/curl:8.11.1@sha256:c1fe1679c34d9784c1b0d1e5f62ac0a79fca01fb6377cdd33e90473c6f9f9a69
  check 'so does a container' 'tunnel 61101' \
    "$(docker run --rm --add-host key.test:192.0.2.1 "$image" -sSk --connect-timeout 5 https://key.test/name || true)"
fi

call() {
  python3 - "$1" <<'PY'
import json, socket, sys
s = socket.socket(socket.AF_UNIX)
s.connect("/run/cswe/exec")
s.sendall((json.dumps({"op": "exec", "command": sys.argv[1], "timeoutMs": 10000}) + "\n").encode())
print(json.loads(s.makefile().readline())["stdout"], end="")
PY
}
check "a command's place" '0::/user.slice/cswe user 0' "$(call 'echo $(cat /proc/self/cgroup) $(id -un) $(cat /proc/self/oom_score_adj)')"
check 'open files' 1048576 "$(call 'ulimit -n')"
check 'a command reaches a host with a key' 'tunnel 61101' "$(call "curl -sSk --resolve key.test:443:192.0.2.1 https://key.test/name 2>&1")"
check 'the sockets' 'root:root 600 root:user 660' "$(stat -c '%U:%G %a' /run/cswe/control /run/cswe/exec | xargs)"
if [[ -e /sys/fs/cgroup/user.slice/memory.swap.max ]]; then
  check 'swap for the agent' max "$(cat /sys/fs/cgroup/user.slice/memory.swap.max)"
fi

up 61102 '"key.test"'
check 'a new tunnel' 'tunnel 61102' "$(in_slice "$agents" "${key[@]}")"
# One whose tunnel has broken says that it is ready, and gets no line before the next one runs.
mkfifo late
tunnels-guest up <late >said &
exec 3>late
until grep -qx ready said; do sleep 0.01; done
up 61102 '"key.test"' &
sleep 0.5
printf '{"port":61101,"hosts":["key.test"]}\n' >&3
exec 3>&-
wait $!
check 'lines arrive in the order of the tunnels' 'tunnel 61102' "$(in_slice "$agents" "${key[@]}")"
# One whose tunnel breaks before that ends at once.
tunnels-guest up <late >said &
exec 3>late
until grep -qx ready said; do sleep 0.01; done
SECONDS=0
exec 3>&-
up 61102 '"key.test"'
check 'a broken tunnel holds up no other' yes "$( ((SECONDS < 3)) && echo yes)"

up 61102 ''
check 'a host that lost its key' '' "$(in_slice "$agents" "${key[@]}")"

pkill -KILL -x -f 'sandbox-exec serve --unix /run/cswe/exec'
up 61102 ''
check 'a call after only the helper ended' yes "$(call 'echo yes')"

pkill -KILL -x -f 'tunnels-guest keep'
sleep 0.2
check 'the helper ends with the keeper' '' "$(pgrep -x -f 'sandbox-exec serve --unix /run/cswe/exec' || true)"
for _ in 1 2 3; do up 61101 '"key.test"' & ups+=($!); done
wait "${ups[@]}"
check 'after the agent ended it all' 'tunnel 61101' "$(in_slice "$agents" "${key[@]}")"
check 'one keeper' 1 "$(pgrep -c -x -f 'tunnels-guest keep')"
check 'its log' '' "$(cat /run/cswe/log)"
exit $failed
