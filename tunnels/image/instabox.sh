#!/bin/bash
# Turns a new machine of InstaBox's (its template `agent-browser`) into what our sandboxes there start from. The template
# has the languages, Docker, Chromium, the GitHub CLI and the small tools.
set -euxo pipefail
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l

# Debian's Git is older than the one we need, also in its backports.
git="git-2.56.1"
apt-get -o DPkg::Lock::Timeout=300 update -qq
apt-get -o DPkg::Lock::Timeout=300 install -y -qq libcurl4-openssl-dev libexpat1-dev libssl-dev zlib1g-dev
curl -fsSLO "https://mirrors.edge.kernel.org/pub/software/scm/git/$git.tar.xz"
sha256sum --check <<<"f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f  $git.tar.xz"
tar -xf "$git.tar.xz"
make -C "$git" -s -j"$(nproc)" prefix=/usr/local sysconfdir=/etc NO_GETTEXT=1 NO_TCLTK=1 INSTALL_SYMLINKS=1 install

# Ours replace the template's own, which come first in the PATH or are what ours would be written over.
rm -f /usr/local/bin/{bun,bunx,pnpm,pnpx,uv,uvx}
export NPM_CONFIG_PREFIX=/usr/local
ln -sf /usr/bin/chromium /usr/local/bin/chromium

# InstaBox's SSH server lets the key of the tunnels in, besides InstaBox's own. No user of the sandbox can change it.
install -m 644 tunnels.pub /etc/ssh/cswe-keys
install -m 644 /dev/stdin /etc/ssh/sshd_config.d/cswe.conf <<'END'
AuthorizedKeysCommand /usr/bin/cat /etc/ssh/cswe-keys
AuthorizedKeysCommandUser nobody
END
sshd -t

# A copy of a sandbox boots with its parent's containers, which Docker would start at once. The note says that it is a copy
# (server/src/sandboxes/copies.ts). An old one was left behind by a server that ended meanwhile.
install -m 644 /dev/stdin /etc/systemd/system/cswe-copied.service <<'END'
[Unit]
Description=Holds back the containers of a sandbox that was just copied
ConditionPathExists=/var/lib/cswe/copying
RequiresMountsFor=/var/lib/cswe
Before=containerd.service docker.service docker.socket
DefaultDependencies=no
After=local-fs.target

[Service]
Type=oneshot
ExecStart=/usr/bin/find /var/lib/cswe/copying -mmin -15 -exec /usr/bin/touch /run/cswe-no-containers \;

[Install]
WantedBy=multi-user.target
END
systemctl enable cswe-copied.service

# InstaBox's profile points curl at a list of certificates of its own, which would hide ours.
echo 'unset CURL_CA_BUNDLE' >>zzz-sandbox.sh

. ./common.sh
