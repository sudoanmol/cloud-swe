#!/usr/bin/env bash
set -euo pipefail

[[ -e /run/reboot-required ]] || exit 0
# After three days it waits no longer: each sandbox is put to sleep first, but its programs don't outlive a new kernel.
# A reboot empties /run.
[[ -e /run/cswe-reboot-waits ]] || touch /run/cswe-reboot-waits
if [[ -n $(find /run/cswe-reboot-waits -mtime +2) ]]; then
  systemctl reboot
  exit
fi
health=$(printf 'header = "Authorization: Bearer %s"' "$(cat /etc/cswe/token)" |
  curl -fsS --max-time 10 --config - http://127.0.0.1:7070/v1/health)
# A server that is still locked has nothing awake.
if jq -e '.status == "locked" or .working == 0' <<<"$health" >/dev/null; then
  systemctl reboot
fi
