#!/bin/bash
# Turns a new machine of Boat's into what our sandboxes there start from. Boat's own image has the languages, Docker,
# Chrome and the GitHub CLI.
set -euxo pipefail
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l

add-apt-repository -y ppa:git-core/ppa
apt-get -o DPkg::Lock::Timeout=300 install -y -qq git jq libnss3-tools ripgrep
ln -sf /usr/bin/google-chrome-stable /usr/local/bin/chromium

# Let our tunnel key in as soon as sshd starts, so early connections finish auth before Boat reports ready.
if [ "$(sshd -T | awk '$1 == "authorizedkeyscommand" { print $2 }')" = "none" ]; then
  install -m 644 tunnels.pub /etc/ssh/cswe-keys
  install -m 644 /dev/stdin /etc/ssh/sshd_config.d/cswe.conf <<'END'
AuthorizedKeysCommand /usr/bin/cat /etc/ssh/cswe-keys
AuthorizedKeysCommandUser nobody
END
  sshd -t
fi

. ./common.sh
