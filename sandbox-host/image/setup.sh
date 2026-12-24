#!/bin/bash
# Runs as root inside the new image (build.sh), beside files/ and the helper.
set -euxo pipefail
PS4='+ $(date +%T) '
cd /setup
export DEBIAN_FRONTEND=noninteractive

# Installing a service must not start it here.
printf '#!/bin/sh\nexit 101\n' >/usr/sbin/policy-rc.d
chmod +x /usr/sbin/policy-rc.d
# A build that is cut off starts over, so nothing has to reach the disk on the way.
echo force-unsafe-io >/etc/dpkg/dpkg.cfg.d/image

cat >/etc/apt/sources.list <<LIST
deb $MIRROR noble main universe
deb $MIRROR noble-updates main universe
deb http://security.ubuntu.com/ubuntu noble-security main universe
LIST
apt-get update -qq
apt-get upgrade -y -qq
apt-get install -y -qq --no-install-recommends linux-image-virtual
kernel=$(ls /lib/modules)
apt-get install -y -qq --no-install-recommends "linux-modules-extra-$kernel" # vmgenid
# The host boots a sandbox with the kernel it was made with, so an upgrade would only take its modules away.
dpkg-query -W -f '${Package}\n' 'linux-image-*' 'linux-modules-*' | xargs apt-mark hold

useradd --create-home --shell /bin/bash user
echo 'user ALL=(ALL) NOPASSWD:ALL' >/etc/sudoers.d/user

# From here on, what e2b-template.ts installs, in its order. Its comments say why.
apt-get install -y -qq software-properties-common
# By hand, because add-apt-repository once hung here for ten minutes.
curl -fsSL 'https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0xF911AB184317630C59970973E363C90F8F1B6217' \
  -o /usr/share/keyrings/git-core.asc
grep '^fpr:*F911AB184317630C59970973E363C90F8F1B6217:' <(gpg --show-keys --with-colons /usr/share/keyrings/git-core.asc)
echo 'deb [signed-by=/usr/share/keyrings/git-core.asc] https://ppa.launchpadcontent.net/git-core/ppa/ubuntu noble main' \
  >/etc/apt/sources.list.d/git-core.list
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /usr/share/keyrings/githubcli-archive-keyring.gpg
echo 'deb [arch=amd64 signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main' \
  >/etc/apt/sources.list.d/github-cli.list
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt-get install -y -qq git curl ca-certificates build-essential python3 python3-pip unzip jq libnss3-tools ripgrep \
  postgresql redis-server gh nodejs
npm install --global --no-fund --no-audit pnpm@11.22.0 agent-browser@0.45.1

curl -fsSL https://get.docker.com | sh
usermod -aG docker user
dpkg-divert --add --rename --divert /usr/bin/runc.real /usr/bin/runc
install -m 755 runc /usr/bin/runc
echo 'ca_certificate = /dev/sandbox-ca.crt' >/etc/sandbox-wgetrc

export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
npx -y playwright@1.66.1 install --with-deps chromium
chown -R user:user /opt/playwright
ln -s "$(find /opt/playwright -path '*/chromium-*/chrome-linux*/chrome' -type f | head -1)" /usr/local/bin/chromium
[ -x /usr/local/bin/chromium ]
install -m 644 sandbox.sh /etc/profile.d/sandbox.sh

sed -i 's/^ssl = on/ssl = off/' /etc/postgresql/*/main/postgresql.conf
# Docker starts at its first use, so a sandbox without containers is ready sooner.
systemctl disable postgresql redis-server docker containerd
systemctl enable docker.socket
# Its socket is there before the helper takes a call, so the first command can use it already.
install -D -m 644 /dev/stdin /etc/systemd/system/docker.socket.d/early.conf <<'CONF'
[Unit]
DefaultDependencies=no
After=local-fs.target
Before=cswe-exec.service
CONF
install -D -m 644 /dev/stdin /etc/systemd/system/docker.service.d/copy.conf <<'CONF'
[Service]
ExecStartPre=/usr/local/lib/cswe-containers
CONF

# Every program that keeps its own list of certificates gets ours: the system's here, Java's by its own package when it
# is installed, and Chromium's for the user. The rest is in sandbox.sh and the runc wrapper.
install -m 644 ca.crt /usr/local/share/ca-certificates/cswe.crt
update-ca-certificates
runuser -u user -- bash -c 'mkdir -p ~/.pki/nssdb && certutil -d sql:$HOME/.pki/nssdb -N --empty-password &&
  certutil -d sql:$HOME/.pki/nssdb -A -t C,, -n cswe -i /usr/local/share/ca-certificates/cswe.crt'

install -m 755 cswe-exec /usr/local/bin/cswe-exec
install -m 755 cswe-network cswe-copy cswe-containers /usr/local/lib/
install -m 644 cswe-exec.service cswe-network.service cswe-copy.service /etc/systemd/system/
systemctl enable cswe-exec cswe-network cswe-copy
# The network is one fixed address, set by cswe-network.
systemctl mask systemd-networkd.service systemd-networkd.socket systemd-networkd-wait-online.service systemd-resolved.service
# Without it a VM can't tell that it was asleep, and it isn't loaded by itself.
echo vmgenid >/etc/modules-load.d/cswe.conf
# Ubuntu empties /tmp at boot. The server's records of commands are there, and they must survive one.
echo 'd /tmp 1777 root root -' >/etc/tmpfiles.d/tmp.conf
echo sandbox >/etc/hostname
printf '127.0.0.1 localhost sandbox\n::1 localhost\n' >/etc/hosts
# Freed space goes back to the host at once.
echo '/dev/vda / ext4 defaults,discard 0 1' >/etc/fstab
# Upgrades by themselves would run while the agent works.
systemctl disable apt-daily.timer apt-daily-upgrade.timer
printf '[Journal]\nSystemMaxUse=50M\n' | install -D -m 644 /dev/stdin /etc/systemd/journald.conf.d/size.conf

# Sleep, wake and copies depend on these. A kernel without one must not become an image.
for module in vsock vmw_vsock_virtio_transport vmgenid virtio_blk virtio_net virtio_pci virtio_balloon ext4 overlay nf_tables; do
  modinfo -k "$kernel" -F name "$module"
done
for option in PAGE_REPORTING PVH; do grep "^CONFIG_$option=y" "/boot/config-$kernel"; done

apt-get clean
rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache /tmp/* /usr/sbin/policy-rc.d /etc/dpkg/dpkg.cfg.d/image /etc/resolv.conf
# Each sandbox makes its own at its first boot.
echo -n >/etc/machine-id
