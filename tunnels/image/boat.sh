#!/bin/bash
# Turns a new machine of Boat's into what our sandboxes there start from. It runs as root in a folder with all the files
# it installs (server/scripts/boat-snapshot.ts). Boat's own image has the languages, Docker, Chrome and the GitHub CLI.
set -euxo pipefail
cd "$(dirname "$0")"
export DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=l
wait_for_lock=(-o DPkg::Lock::Timeout=300)

# Git 2.54 has hooks that are set in its config, which keep the co-author line in repositories that use husky.
add-apt-repository -y ppa:git-core/ppa
apt-get "${wait_for_lock[@]}" install -y -qq git jq libnss3-tools ripgrep
npm install --global --no-fund --no-audit pnpm@11.22.0 bun@1.5.0 agent-browser@0.45.1
pip3 install --quiet --no-cache-dir --break-system-packages uv==0.13.17
ln -sf /usr/bin/google-chrome-stable /usr/local/bin/chromium
install -d -o user -g user /opt/playwright
install -m 644 sandbox.sh /etc/profile.d/sandbox.sh

# Every program that keeps its own list of certificates gets ours: the system's here, Chrome's for the user, those of
# containers through the wrapper of runc. The rest is in sandbox.sh.
install -m 644 ca.crt /usr/local/share/ca-certificates/cswe.crt
update-ca-certificates
runuser -u user -- bash -c 'mkdir -p ~/.pki/nssdb
  certutil -d sql:$HOME/.pki/nssdb -L >/dev/null 2>&1 || certutil -d sql:$HOME/.pki/nssdb -N --empty-password
  certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n cswe -i /usr/local/share/ca-certificates/cswe.crt'
dpkg-divert --add --rename --divert /usr/bin/runc.real /usr/bin/runc
install -m 755 runc /usr/bin/runc
echo 'ca_certificate = /dev/sandbox-ca.crt' >/etc/sandbox-wgetrc

# Containers and what Docker does itself are below `user.slice`, with the agent's other programs: what `tunnels-guest`
# allows there, such as swap, counts for them too.
install -D -m 644 /dev/stdin /etc/docker/daemon.json <<<'{ "cgroup-parent": "user-cswe.slice" }'
for service in docker containerd; do
  install -D -m 644 /dev/stdin "/etc/systemd/system/$service.service.d/cswe.conf" <<<$'[Service]\nSlice=user-cswe.slice'
done
systemctl daemon-reload
systemctl restart containerd docker

install -m 755 sandbox-exec /usr/local/bin/sandbox-exec
install -m 755 tunnels-guest /usr/local/bin/tunnels-guest
# The server's records of commands. A sandbox wakes on another machine, without what was in /tmp.
install -d /var/lib/cswe
install -d -m 1777 /var/lib/cswe/commands
# They take seconds of each login, and a tunnel is one.
chmod -x /etc/update-motd.d/*

apt-get clean
rm -rf /root/.npm/_cacache "$PWD"
sync
