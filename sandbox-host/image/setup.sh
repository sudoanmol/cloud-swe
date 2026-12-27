#!/bin/bash
# Runs as root in a container on the new image (build.sh), beside files/ and the helper.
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

apt-get install -y -qq software-properties-common
# Adds an apt repository, whose packages must be signed with one of these keys. apt trusts every key in the file it is
# given, so there may be no other in it.
repository() {
  local name=$1 keys=$2 allowed=$3 packages=$4 found key
  GNUPGHOME=$(mktemp -d)
  export GNUPGHOME
  curl -fsSL "$keys" | gpg --batch --quiet --import
  found=$(gpg --batch --list-keys --with-colons | awk -F: '$1 == "pub" { main = 1 } $1 == "fpr" && main { print $10; main = 0 }')
  [[ -n $found ]]
  for key in $found; do [[ " $allowed " == *" $key "* ]]; done
  gpg --batch --export >"/usr/share/keyrings/$name.gpg"
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/$name.gpg] $packages" >"/etc/apt/sources.list.d/$name.list"
}
repository git-core \
  'https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0xF911AB184317630C59970973E363C90F8F1B6217' \
  F911AB184317630C59970973E363C90F8F1B6217 'https://ppa.launchpadcontent.net/git-core/ppa/ubuntu noble main'
repository github-cli https://cli.github.com/packages/githubcli-archive-keyring.gpg \
  '2C6106201985B60E6C7AC87323F3D4EA75716059 7F38BBB59D064DBCB3D84D725612B36462313325' 'https://cli.github.com/packages stable main'
repository nodesource https://deb.nodesource.com/gpgkey/nodesource.gpg.key \
  6F71F525282841EEDAF851B42F59B5F99B1BE0B4 'https://deb.nodesource.com/node_24.x nodistro main'
repository docker https://download.docker.com/linux/ubuntu/gpg \
  9DC858229FC7DD38854AE2D88D81803C0EBFCD88 'https://download.docker.com/linux/ubuntu noble stable'
# Without one of them, Ubuntu's older package would be installed instead. Git 2.54 has hooks that are set in its config,
# which keep the co-author line in repositories that use husky.
apt-get update -qq --error-on=any
apt-get install -y -qq git curl ca-certificates build-essential python3 python3-pip unzip jq libnss3-tools ripgrep rustup \
  gh nodejs docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
npm install --global --no-fund --no-audit pnpm@11.22.0 bun@1.5.0 agent-browser@0.45.1
pip3 install --quiet --no-cache-dir --break-system-packages uv==0.13.17
arch=$(dpkg --print-architecture)
declare -A go_sha256=(
  [amd64]=174b28eaedab04ef98bf14ee72d24122d14f66fcde618c76028b61d9f88fff91
  [arm64]=6646f0fca41f88090aef3ebbfc2b93a80b33c329f16f8a140302809eea0ebbdb
)
curl -fsSL -o go.tar.gz "https://go.dev/dl/go1.27.5.linux-$arch.tar.gz"
echo "${go_sha256[$arch]} go.tar.gz" | sha256sum --check
tar -xzf go.tar.gz -C /usr/local
rm go.tar.gz
ln -s /usr/local/go/bin/go /usr/local/go/bin/gofmt /usr/local/bin/
# As the user, who may then add another version or a target.
runuser -u user -- rustup toolchain install 1.100.1 --profile minimal --component clippy,rustfmt
runuser -u user -- rustup default 1.100.1

usermod -aG docker user
# Diverted, so an upgrade of Docker's package replaces the real runc and never our wrapper.
dpkg-divert --add --rename --divert /usr/bin/runc.real /usr/bin/runc
install -m 755 runc /usr/bin/runc
echo 'ca_certificate = /dev/sandbox-ca.crt' >/etc/sandbox-wgetrc

# A project's own Playwright version adds its browser to the same folder.
export PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
npx -y playwright@1.66.1 install --with-deps chromium
chown -R user:user /opt/playwright
ln -s "$(find /opt/playwright -path '*/chromium-*/chrome-linux*/chrome' -type f | head -1)" /usr/local/bin/chromium
[ -x /usr/local/bin/chromium ]
install -m 644 sandbox.sh /etc/profile.d/sandbox.sh

# Docker starts at its first use, so a sandbox without containers is ready sooner.
systemctl disable docker containerd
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
install -m 755 cswe-network cswe-copy cswe-containers cswe-swap /usr/local/lib/
install -m 644 cswe-exec.service cswe-network.service cswe-copy.service cswe-swap.service /etc/systemd/system/
systemctl enable cswe-exec cswe-network cswe-copy cswe-swap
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
# The swapfile (cswe-swap) is a safety net, not a tier of memory: swap only under real pressure, and keep its writes small.
printf 'vm.swappiness=10\nvm.page-cluster=0\n' >/etc/sysctl.d/cswe-swap.conf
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
