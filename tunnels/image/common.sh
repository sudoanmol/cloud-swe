# shellcheck shell=bash
# What the images of all providers share. The recipe of each one (boat.sh, instabox.sh) runs it at its end, as root, in a
# folder with all the files that it installs (server/scripts/snapshot.ts). By then there are Git 2.54 or newer, whose
# config can set hooks, which keep the co-author line in repositories that use husky, Docker, a browser at
# /usr/local/bin/chromium, jq, certutil and ripgrep.

npm install --global --no-fund --no-audit pnpm@11.22.0 bun@1.5.0 agent-browser@0.45.1
pip3 install --quiet --no-cache-dir --break-system-packages uv==0.13.17
install -d -o user -g user /opt/playwright
# Its name puts it after what a provider has there.
install -m 644 zzz-sandbox.sh /etc/profile.d/zzz-sandbox.sh

# Every program that keeps its own list of certificates gets ours: the system's here, Chrome's for the user, those of
# containers through the wrapper of runc. The rest is in zzz-sandbox.sh.
install -m 644 ca.crt /usr/local/share/ca-certificates/cswe.crt
update-ca-certificates
runuser -u user -- bash -c 'cd && mkdir -p ~/.pki/nssdb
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
# The server's records of commands, where they outlast a sandbox's sleep. /tmp may not.
install -d /var/lib/cswe
install -d -m 1777 /var/lib/cswe/commands
# They take seconds of each login, and a tunnel is one.
chmod -x /etc/update-motd.d/*

apt-get clean
rm -rf /root/.npm/_cacache "$PWD"
sync
