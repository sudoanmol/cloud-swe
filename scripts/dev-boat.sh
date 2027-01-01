#!/usr/bin/env bash
# Sandboxes at Boat for a server on this machine, a Mac or Linux, beside a deployed one on the same account.
#   scripts/dev-boat.sh tunnels <folder>   holds the tunnels until it is stopped, at <folder>/api.sock
#   scripts/dev-boat.sh snapshot <folder>  saves what new sandboxes start from, which takes one of the plan's starts.
#                                          Needs the first running, and BOAT_API_KEY and BOAT_SNAPSHOT set. Again after a
#                                          change to tunnels/image, tunnels/guest or deploy/sandbox-exec.sh.
# The folder keeps the keys. Give the server TUNNELS_SOCKET=<folder>/api.sock and the same BOAT_SNAPSHOT.
set -euo pipefail
umask 077

usage='usage: scripts/dev-boat.sh tunnels|snapshot <folder>'
what=${1:?$usage}
mkdir -p "${2:?$usage}/ca"
keys=$(cd "$2" && pwd)
cd "$(dirname "$0")/.."

case $what in
  tunnels)
    # As deploy/install.sh makes them. Of a Mac's own openssl, `named_curve` has to be asked for.
    if [[ ! -e $keys/ca/key.pem ]]; then
      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -pkeyopt ec_param_enc:named_curve -nodes -days 3650 \
        -subj '/CN=Cloud SWE sandboxes' -addext 'basicConstraints=critical,CA:TRUE,pathlen:0' \
        -addext 'keyUsage=critical,keyCertSign' -keyout "$keys/ca/key.new" -out "$keys/ca/ca.crt" 2>/dev/null
      mv "$keys/ca/key.new" "$keys/ca/key.pem"
    fi

    [[ -e $keys/ssh.key ]] || ssh-keygen -q -t ed25519 -N '' -C cloud-swe -f "$keys/ssh.key"
    (cd tunnels/host && go build -trimpath -o "$keys/cloud-swe-tunnels" .)
    exec "$keys/cloud-swe-tunnels" -data "$keys" -tunnels "$keys/api.sock"
    ;;
  snapshot)
    # Under the deployed server's name, its next sandboxes would trust this machine's keys and not its own.
    if [[ ${BOAT_SNAPSHOT:-cloud-swe} == cloud-swe ]]; then
      echo "Set BOAT_SNAPSHOT to a name of its own: cloud-swe is the deployed server's." >&2
      exit 1
    fi

    bash deploy/sandbox-exec.sh amd64 "$keys/sandbox-exec"
    guest=$(tunnels/guest/build.sh)
    cd server
    TUNNELS_SOCKET=$keys/api.sock exec bun scripts/boat-snapshot.ts "$keys/sandbox-exec" "$guest"
    ;;
  *)
    echo "$usage" >&2
    exit 1
    ;;
esac
