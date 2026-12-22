// Embedded host-prepare and helper-install shell scripts for provisioning compute hosts (GY-3419..GY-4313).
import { cpuSysfs, hostShimDigest, hostShimScript } from './host-shim.js';
import { shellQuote } from './install/transport.js';
import { trialAppArmorProfilePath, trialAppArmorProfileText } from './merge-writer/trial-apparmor.js';

/** GY-3419, GY-3879: run as gy-compute with its home and the host's Docker version: fetch the static rootless extras and slirp4netns into that home unless a copy is there, and print the setup tool's path. */
const fetchRootlessExtras = String.raw`set -eu
home=$1 version=$2 dir="$1/.mainworks/rootless/docker-rootless-extras"
if [ -x "$dir/dockerd-rootless-setuptool.sh" ] && [ -x "$dir/slirp4netns" ]; then echo "$dir/dockerd-rootless-setuptool.sh"; exit 0; fi
command -v curl >/dev/null || { echo "Install curl, then run this again." >&2; exit 1; }
[ -n "$version" ] || { echo "docker --version answered no version: install Docker, then run this again." >&2; exit 1; }
arch=$(uname -m)
case "$arch" in x86_64|aarch64) ;; *) echo "No static Docker rootless extras for $arch: install dockerd-rootless-setuptool.sh and slirp4netns, then run this again." >&2; exit 1 ;; esac
slirp=v1.3.7
mkdir -p "$dir"
echo "Fetching Docker rootless extras $version and slirp4netns $slirp into gy-compute's home..." >&2
rm -f "$home/.mainworks/rootless/extras-$version.tgz" "$dir/slirp4netns-$arch" "$dir/SHA256SUMS"
curl -fsSL --retry 3 -o "$home/.mainworks/rootless/extras-$version.tgz" "https://download.docker.com/linux/static/stable/$arch/docker-rootless-extras-$version.tgz"
tar -xzf "$home/.mainworks/rootless/extras-$version.tgz" -C "$home/.mainworks/rootless"
curl -fsSL --retry 3 -o "$dir/slirp4netns-$arch" "https://github.com/rootless-containers/slirp4netns/releases/download/$slirp/slirp4netns-$arch"
curl -fsSL --retry 3 -o "$dir/SHA256SUMS" "https://github.com/rootless-containers/slirp4netns/releases/download/$slirp/SHA256SUMS"
grep "slirp4netns-$arch\$" "$dir/SHA256SUMS" | (cd "$dir" && sha256sum -c - >&2) || { echo "The fetched slirp4netns did not verify." >&2; exit 1; }
chmod 755 "$dir/slirp4netns-$arch"; ln -sfn "slirp4netns-$arch" "$dir/slirp4netns"
for tool in dockerd-rootless-setuptool.sh dockerd-rootless.sh rootlesskit; do
  [ -x "$dir/$tool" ] || { echo "The fetched Docker rootless extras lack $tool." >&2; exit 1; }
done
"$dir/rootlesskit" --version >/dev/null && "$dir/slirp4netns" --version >/dev/null || { echo "The fetched rootless tools do not run on $arch." >&2; exit 1; }
echo "$dir/dockerd-rootless-setuptool.sh"
`;

/** Shared helper-installation lines used by both `host prepare` and GY-4313's stale-helper replacement over SSH. */
function hostHelperInstallLines(publicKey: string, shim: { script: string; digest: string }, signer: string) {
  const helper = `mainworks-host-shim-${shim.digest}`;
  const [type, body] = publicKey.trim().split(/\s+/);
  return `cat > /usr/local/bin/${helper} <<'MAINWORKS_SHIM'
${shim.script}MAINWORKS_SHIM
chmod 755 /usr/local/bin/${helper}
# Helper updates this machine signs are the only ones the helper takes (GY-3879).
signers=/etc/ssh/mainworks_helper_signers
signer=${shellQuote(`mainworks-helper namespaces="mainworks-helper" ${signer}`)}
touch "$signers"; grep -qxF "$signer" "$signers" || echo "$signer" >> "$signers"; chmod 644 "$signers"
home=$(getent passwd "$user" | cut -d: -f6)
# Everything under $user's home is read and written as $user, never as root (GY-3879): a link planted there reaches only what $user may.
as_home() { sudo -u "$user" "$@"; }
# This machine's key, bound to its own helper, beside other installs' keys: only its own older line is replaced.
keys="$home/.ssh/authorized_keys"
line=${shellQuote(`restrict,command="${helper}" ${publicKey.trim()}`)}
as_home sh -c 'umask 077; mkdir -p "$1/.ssh"; chmod 700 "$1/.ssh"; keys="$1/.ssh/authorized_keys"; touch "$keys"
grep -qxF "$2" "$keys" || { rm -f "$keys.new"; { grep -vF "$3" "$keys" || true; echo "$2"; } > "$keys.new"; mv "$keys.new" "$keys"; }
chmod 600 "$keys"' sh "$home" "$line" ${shellQuote(` ${type} ${body}`)}
# Helpers no key names are left from older releases: remove them. A shared key names its helper followed by --home (GY-3834).
named=$(as_home cat "$keys")
for helper in /usr/local/bin/mainworks-host-shim*; do
  [ -e "$helper" ] || continue
  printf '%s\n' "$named" | grep -qF -e "command=\\"\${helper##*/}\\"" -e "command=\\"\${helper##*/} " || rm -f "$helper"
done
# The helper just installed runs, not an update it took earlier.
as_home sh -c 'mkdir -p "$1/.mainworks"; rm -f "$1/.mainworks/shims/$2-"*' sh "$home" ${helper}`;
}

export function hostHelperReplaceScript(
  publicKey: string,
  options: { hostUser: string; signer: string; shim?: { script: string; digest: string } },
) {
  const shim = options.shim ?? { script: hostShimScript, digest: hostShimDigest };
  return `set -eu\nuser=${options.hostUser}\n${hostHelperInstallLines(publicKey, shim, options.signer)}\n`;
}

/** The one-time script `host prepare` prints for the host's owner to run with sudo (GY-3688). */
export function buildHostPrepareScript(
  publicKey: string,
  options: { hostUser: string; computePort: number; signer: string; shim?: { script: string; digest: string } },
) {
  const shim = options.shim ?? { script: hostShimScript, digest: hostShimDigest };
  const { hostUser, computePort, signer } = options;
  return `#!/bin/sh
# Run once on the host with: sudo sh prepare.sh
# Creates ${hostUser}: no sudo, not in the docker group, its own rootless Docker. This machine's key
# may only run mainworks-host-shim as ${hostUser}: no shell, pty, port or agent forwarding.
set -eu
user=${hostUser}
target="$user@$(hostname)"
command -v python3 >/dev/null && command -v git >/dev/null || { echo "Install python3 and git, then run this again." >&2; exit 1; }
id "$user" >/dev/null 2>&1 || useradd --create-home --shell /bin/sh "$user"
gpasswd -d "$user" docker >/dev/null 2>&1 || true
grep -q "^$user:" /etc/subuid || usermod --add-subuids 300000-365535 --add-subgids 300000-365535 "$user"
loginctl enable-linger "$user"
# Shards start nested sandboxes; where the host enforces AppArmor, Docker runs them under this profile (GY-3549).
if [ "$(cat /sys/module/apparmor/parameters/enabled 2>/dev/null)" = Y ]; then
  printf %s ${shellQuote(trialAppArmorProfileText)} > ${trialAppArmorProfilePath} && apparmor_parser -r -W ${trialAppArmorProfilePath}
fi
${hostHelperInstallLines(publicKey, shim, signer)}
uid=$(id -u "$user")
# Keep the build user's whole tree below the factory services, including rootless Docker; its memory
# throttles at 70% of RAM and stops at 85%, so build load slows down instead of freezing the machine (GY-5613).
mem=$(cat /proc/meminfo | sed -n 's/^MemTotal: *\\([0-9]*\\) kB$/\\1/p')
high=$((mem * 1024 * 70 / 100)) max=$((mem * 1024 * 85 / 100))
mkdir -p "/etc/systemd/system/user-$uid.slice.d"
printf '[Slice]\\nCPUWeight=20\\nMemoryHigh=%s\\nMemoryMax=%s\\n' "$high" "$max" > "/etc/systemd/system/user-$uid.slice.d/50-mainworks-compute.conf"
systemctl daemon-reload
systemctl set-property --runtime "user-$uid.slice" CPUWeight=20 MemoryHigh="$high" MemoryMax="$max"
# Rootless Docker for $user (GY-3419): the host's own extras when both tools are installed, else the
# static rootless extras for the host's reported Docker version plus a static slirp4netns fetched
# into $user's home, as $user — nothing is fetched when a copy is already there. The setup tool writes the
# daemon's unit with its own directory first on PATH, so the fetched rootlesskit and slirp4netns are
# the ones the daemon runs.
if command -v dockerd-rootless-setuptool.sh >/dev/null && command -v slirp4netns >/dev/null; then
  setuptool=$(command -v dockerd-rootless-setuptool.sh)
else
  version=\$(docker --version 2>/dev/null | sed -n 's/^Docker version \\([0-9][0-9.]*\\).*/\\1/p')
  setuptool=$(as_home sh -c ${shellQuote(fetchRootlessExtras)} sh "$home" "$version")
fi
# The setup tool runs the docker beside it (GY-3697): where docker lives elsewhere, link it there.
tooldir=$(dirname "$setuptool")
in_tooldir() { case "$tooldir" in "$home"/*) as_home "$@" ;; *) "$@" ;; esac; }
if ! in_tooldir test -x "$tooldir/docker"; then
  docker=$(command -v docker) || { echo "Install Docker, then run this again." >&2; exit 1; }
  in_tooldir ln -sfn "$docker" "$tooldir/docker"
fi
for _ in 1 2 3 4 5 6 7 8 9 10; do [ -S "/run/user/$uid/bus" ] && break; sleep 1; done
as_user() { sudo -u "$user" XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" PATH="$tooldir:$PATH" "$@"; }
as_user "$setuptool" install
# Docker must come back after a reboot: enable the user unit and check it.
as_user systemctl --user enable docker.service || true
enabled=$(as_user systemctl --user is-enabled docker.service || true)
active=$(as_user systemctl --user is-active docker.service || true)
[ "$enabled" = enabled ] || { echo "Docker for $user does not start at boot: docker.service is \${enabled:-unknown}. See journalctl --user -u docker.service as $user, then run this again." >&2; exit 1; }
[ "$active" = active ] || { echo "Docker for $user is not running: docker.service is \${active:-unknown}. See journalctl --user -u docker.service as $user, then run this again." >&2; exit 1; }
echo "Docker for $user: running and starts at boot"
# A check that declares Compose services runs whole on this host, so its rootless Docker needs the Compose plugin.
if sudo -u "$user" docker compose version >/dev/null 2>&1; then echo "Docker Compose plugin: found. Checks that declare Compose services can run here."
else echo "Docker Compose plugin: missing. This host's rootless Docker needs it to run checks that declare Compose services; install docker-compose-plugin and they run here. Test shards work without it."; fi
# GY-4008: shared builds run a compute machine hot; on the owner's word, a boot unit keeps turbo or boost off across reboots.
cpu=${cpuSysfs}
if [ -w "$cpu/intel_pstate/no_turbo" ]; then turbo="$cpu/intel_pstate/no_turbo" off=1 name=Turbo
elif [ -w "$cpu/cpufreq/boost" ]; then turbo="$cpu/cpufreq/boost" off=0 name=Boost
else turbo=; fi
if [ -n "$turbo" ] && [ -e /etc/systemd/system/mainworks-turbo-off.service ]; then echo "$name: kept off at every boot"
elif [ -n "$turbo" ]; then
  printf '%s comes back on at every reboot. Keep it off, so shared builds run cooler? [y/N] ' "$name"
  read -r answer || answer=
  case "$answer" in
    y|Y|yes|Yes|YES)
      cat > /etc/systemd/system/mainworks-turbo-off.service <<MAINWORKS_UNIT
[Unit]
Description=Keep $name off (Mainworks compute)
[Service]
Type=oneshot
ExecStart=/bin/sh -c 'echo $off > $turbo'
[Install]
WantedBy=multi-user.target
MAINWORKS_UNIT
      systemctl daemon-reload
      systemctl enable --now mainworks-turbo-off
      echo "$name: off now and at every boot" ;;
    *) echo "$name: left as it is" ;;
  esac
fi
# Tailscale SSH on port 22 ignores authorized_keys, so the shim: give $user its own OpenSSH on port ${computePort}.
if tailscale debug prefs 2>/dev/null | grep -q '"RunSSH": *true'; then
  sshd=$(command -v sshd) || { echo "Install the OpenSSH server (sshd), then run this again." >&2; exit 1; }
  ssh-keygen -A
  cat > /etc/ssh/sshd_mainworks_config <<MAINWORKS_SSHD
Port ${computePort}
AllowUsers $user
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
AllowTcpForwarding no
AllowAgentForwarding no
AllowStreamLocalForwarding no
X11Forwarding no
PermitTunnel no
PermitTTY no
AcceptEnv MAINWORKS_SIGNERS
PidFile /run/mainworks-sshd.pid
MAINWORKS_SSHD
  "$sshd" -t -f /etc/ssh/sshd_mainworks_config
  cat > /etc/systemd/system/mainworks-sshd.service <<MAINWORKS_UNIT
[Unit]
Description=OpenSSH for $user only (Mainworks compute, port ${computePort})
After=network.target
[Service]
ExecStart=$sshd -D -f /etc/ssh/sshd_mainworks_config
Restart=always
[Install]
WantedBy=multi-user.target
MAINWORKS_UNIT
  systemctl daemon-reload
  systemctl enable --now mainworks-sshd
  # An older prepare's config forced one helper for every key: restart so this config is the one serving.
  systemctl restart mainworks-sshd
  if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then ufw allow in on tailscale0 to any port ${computePort} proto tcp; fi
  target="$target:${computePort}"
  echo "Port 22 here is Tailscale SSH, which skips the shim. Tailnet check: in your tailnet policy, every ssh rule reaching this machine needs action check, never accept, so no account here logs in unattended. Mainworks reaches $user on port ${computePort}."
fi
echo "Ready. On the Mainworks machine run: mainworks host add $target"
`;
}
