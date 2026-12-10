#!/usr/bin/env bash
# Run as the unprivileged Relay account on the lab host. No sudo or host installs.
set -u -o pipefail
umask 077
base=$(mktemp -d /tmp/relay-runtime-lab.XXXXXXXX) || exit 1
unit=relay-runtime-lab-$(basename "$base" | tr '[:upper:]' '[:lower:]')
start=$(date -u +%FT%TZ)
cleanup() {
  systemctl --user stop "$unit" 2>/dev/null || true
  rm -rf -- "$base"
  echo "CLEANUP scratch_removed=$([ ! -e "$base" ] && echo yes || echo no) unit_active=$(systemctl --user is-active "$unit" 2>/dev/null || true)"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
baseline() {
  systemctl show relay-pwa.service -p ActiveState -p MainPID -p NRestarts | sort
  printf 'health='; curl -s -o /dev/null -w '%{http_code}\n' --max-time 3 http://127.0.0.1:4388/api/health || true
  ss -H -lnt | awk '{print $1,$4}' | sort | sha256sum | sed 's/  -.*/ listeners_sha256/'
  ip route | sort | sha256sum | sed 's/  -.*/ routes_sha256/'
  findmnt -rn -o TARGET,SOURCE,FSTYPE | sort | sha256sum | sed 's/  -.*/ mounts_sha256/'
  awk '/MemAvailable/ {print "available_kib=" $2}' /proc/meminfo
  df -Pm /tmp | awk 'NR==2 {print "free_mib=" $4}'
  cat /proc/pressure/{cpu,memory,io}
  awk '/^oom_kill / {print}' /proc/vmstat
}
echo "START $start"
echo BASELINE; baseline
avail=$(awk '/MemAvailable/ {print $2}' /proc/meminfo); free=$(df -Pm /tmp | awk 'NR==2 {print $4}')
[ "$avail" -ge 2457600 ] && [ "$free" -ge 12288 ] && [ "$(systemctl show relay-pwa.service -p ActiveState --value)" = active ] && [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:4388/api/health)" = 401 ] || { echo PRECONDITION_FAILED; exit 1; }
[ -n "$(awk '/^oom_kill /{print $2}' /proc/vmstat)" ] || { echo OOM_COUNTER_UNAVAILABLE; exit 1; }
initial_pid=$(systemctl show relay-pwa.service -p MainPID --value); initial_restarts=$(systemctl show relay-pwa.service -p NRestarts --value); oom=$(awk '/^oom_kill /{print $2}' /proc/vmstat)
# watchdog samples once per second and kills the entire unit on a guard breach.
run_guarded() {
  local tag=$1 command=$2 elapsed=0 low=0 reason='' cg peak=0 pids=0 sample ready_at=''
  local file_limit=16384; [ "$tag" = acquire ] && file_limit=524288
  systemd-run --user --quiet --unit="$unit" --property=MemoryHigh=1200M --property=MemoryMax=1400M --property=CPUQuota=75% --property=TasksMax=64 --property=RuntimeMaxSec=300 --property=TimeoutStopSec=5 --property=KillMode=control-group /bin/bash -c "ulimit -f $file_limit; $command" >"$base/$tag.launch" 2>&1 || { cat "$base/$tag.launch"; return 1; }
  cg=$(systemctl --user show "$unit" -p ControlGroup --value)
  echo "GUARD $tag cgroup=$cg cpu=$(cat /sys/fs/cgroup"$cg"/cpu.max 2>/dev/null) high=$(cat /sys/fs/cgroup"$cg"/memory.high 2>/dev/null) max=$(cat /sys/fs/cgroup"$cg"/memory.max 2>/dev/null) pids=$(cat /sys/fs/cgroup"$cg"/pids.max 2>/dev/null)"
  if [ "$(systemctl --user is-active "$unit" 2>/dev/null)" = active ]; then
    [ "$(cat "/sys/fs/cgroup$cg/cpu.max")" = '75000 100000' ] && [ "$(cat "/sys/fs/cgroup$cg/memory.high")" = 1258291200 ] && [ "$(cat "/sys/fs/cgroup$cg/memory.max")" = 1468006400 ] && [ "$(cat "/sys/fs/cgroup$cg/pids.max")" = 64 ] || { echo GUARD_READBACK_FAILED; exit 1; }
  fi
  while [ "$(systemctl --user is-active "$unit" 2>/dev/null)" = active ]; do
    sleep 1; elapsed=$((elapsed+1))
    [ -r "/sys/fs/cgroup$cg/memory.peak" ] && peak=$(cat "/sys/fs/cgroup$cg/memory.peak")
    [ -r "/sys/fs/cgroup$cg/pids.peak" ] && pids=$(cat "/sys/fs/cgroup$cg/pids.peak")
    [ -z "$ready_at" ] && [ -f "$base/$tag.log" ] && grep -q RELAY_GUEST_READY "$base/$tag.log" && ready_at=$elapsed
    sample=$(awk '/MemAvailable/ {print $2}' /proc/meminfo); [ "$sample" -lt 1310720 ] && low=$((low+1)) || low=0
    [ "$sample" -lt 1048576 ] && reason=memory_critical
    [ "$low" -ge 3 ] && reason=memory_low
    [ "$(df -Pm /tmp | awk 'NR==2 {print $4}')" -lt 10240 ] && reason=disk_low
    [ "$(du -sm "$base" | awk '{print $1}')" -gt 4096 ] && reason=scratch_limit
    [ "$(awk '/^oom_kill /{print $2}' /proc/vmstat)" != "$oom" ] && reason=host_oom
    [ "$(systemctl show relay-pwa.service -p MainPID --value)" != "$initial_pid" ] && reason=controller_pid
    [ "$(systemctl show relay-pwa.service -p NRestarts --value)" != "$initial_restarts" ] && reason=controller_restart
    [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:4388/api/health)" != 401 ] && reason=controller_health
    awk '/^some / {split($2,a,"="); if (a[2] > 80) exit 1}' /proc/pressure/cpu || reason=cpu_pressure
    awk '/^some / {split($2,a,"="); if (a[2] > 10) exit 1}' /proc/pressure/memory /proc/pressure/io || reason=memory_or_io_pressure
    if [ "$tag" = firecracker ] && [ -n "$ready_at" ] && grep -q 'Power off not available: System halted instead' "$base/$tag.log"; then
      echo "GUEST_HALTED stopping_exact_unit"; systemctl --user stop "$unit"; break
    fi
    if [ "$tag" != acquire ] && [ "$elapsed" -ge 120 ] && [ -z "$ready_at" ]; then reason=guest_ready_timeout; fi
    if [ -n "$reason" ]; then echo "WATCHDOG_STOP $tag reason=$reason"; systemctl --user stop "$unit"; break; fi
  done
  echo "RUN $tag elapsed_s=$elapsed ready_s=${ready_at:-none} sampled_peak_bytes=$peak sampled_pids_peak=$pids reason=${reason:-none}"
  systemctl --user show "$unit" -p Result -p ExecMainCode -p ExecMainStatus -p CPUUsageNSec -p MemoryPeak 2>/dev/null || true
  [ -f "$base/$tag.log" ] && { echo "LOG $tag"; tail -c 32768 "$base/$tag.log"; }
  if [ -n "$reason" ]; then exit 1; fi
  local result; result=$(systemctl --user show "$unit" -p Result --value)
  systemctl --user reset-failed "$unit" 2>/dev/null || true
  [ "$result" = success ]
}
cat > "$base/acquire.sh" <<'STAGE'
set -eu
cd "$1"
mkdir -p packages extracted root/{bin,dev,proc,sys} firmware
cd packages
apt-get download linux-image-6.8.0-151-generic=6.8.0-151.151 qemu-system-x86=1:8.2.2+ds-0ubuntu1.20 qemu-system-common=1:8.2.2+ds-0ubuntu1.20 qemu-system-data=1:8.2.2+ds-0ubuntu1.20 seabios=1.16.3-2 libaio1t64 libfdt1 libslirp0 liburing2 libpmem1 librdmacm1t64 libibverbs1 libpixman-1-0 libndctl6 libdaxctl1 binutils-x86-64-linux-gnu binutils-common libbinutils libctf0 libctf-nobfd0 libsframe1 > ../downloads.log 2>&1
sha256sum *.deb > ../package-sha256.txt
for deb in *.deb; do dpkg-deb -x "$deb" ../extracted; done
cd ..
cp /usr/bin/busybox root/bin/busybox
cat > root/init <<'INIT'
#!/bin/busybox sh
/bin/busybox mount -t proc proc /proc
/bin/busybox echo RELAY_GUEST_READY
/bin/busybox sleep 3
/bin/busybox poweroff -f
INIT
chmod 755 root/init
(cd root && find . -print | cpio -o -H newc 2>/dev/null | gzip -1 > ../initramfs.gz)
sed 's@mktemp /tmp/vmlinux-XXX@mktemp "$TMPDIR/vmlinux-XXX"@' /usr/src/linux-headers-6.8.0-151/scripts/extract-vmlinux > extract-vmlinux
ln -s x86_64-linux-gnu-readelf extracted/usr/bin/readelf
export TMPDIR="$PWD" PATH="$PWD/extracted/usr/bin:$PATH" LD_LIBRARY_PATH="$PWD/extracted/usr/lib/x86_64-linux-gnu"
sh extract-vmlinux extracted/boot/vmlinuz-6.8.0-151-generic > vmlinux
sha256sum extracted/boot/vmlinuz-6.8.0-151-generic vmlinux initramfs.gz
curl --fail --silent --show-error --location --max-time 90 -O https://github.com/firecracker-microvm/firecracker/releases/download/v1.10.1/firecracker-v1.10.1-x86_64.tgz
curl --fail --silent --show-error --location --max-time 30 -O https://github.com/firecracker-microvm/firecracker/releases/download/v1.10.1/firecracker-v1.10.1-x86_64.tgz.sha256.txt
sha256sum -c firecracker-v1.10.1-x86_64.tgz.sha256.txt
tar xzf firecracker-v1.10.1-x86_64.tgz
STAGE
run_guarded acquire "bash '$base/acquire.sh' '$base' > '$base/acquire.log' 2>&1" || echo ACQUIRE_GUARD_FAILED
[ -f "$base/package-sha256.txt" ] && cat "$base/package-sha256.txt"
if [ -s "$base/vmlinux" ] && [ -f "$base/firecracker-v1.10.1-x86_64.tgz.sha256.txt" ] && (cd "$base" && sha256sum -c firecracker-v1.10.1-x86_64.tgz.sha256.txt >/dev/null 2>&1); then
  fc=$(find "$base" -type f -name 'firecracker-v1.10.1-x86_64' | head -1)
  cat > "$base/fc.json" <<JSON
{"drives":[],"boot-source":{"kernel_image_path":"$base/vmlinux","initrd_path":"$base/initramfs.gz","boot_args":"console=ttyS0 reboot=k panic=1 pci=off"},"machine-config":{"vcpu_count":1,"mem_size_mib":256,"smt":false}}
JSON
  run_guarded firecracker "'$fc' --no-api --config-file '$base/fc.json' > '$base/firecracker.log' 2>&1" || true
else echo FIRECRACKER_UNAVAILABLE; fi
if [ -x "$base/extracted/usr/bin/qemu-system-x86_64" ] && [ -f "$base/initramfs.gz" ]; then
  run_guarded qemu "export LD_LIBRARY_PATH='$base/extracted/usr/lib/x86_64-linux-gnu'; exec '$base/extracted/usr/bin/qemu-system-x86_64' -L '$base/extracted/usr/share/qemu' -bios '$base/extracted/usr/share/seabios/bios.bin' -accel kvm -machine pc -cpu host -smp 1 -m 256 -nodefaults -nic none -display none -serial stdio -monitor none -no-reboot -kernel '$base/extracted/boot/vmlinuz-6.8.0-151-generic' -initrd '$base/initramfs.gz' -append 'console=ttyS0 reboot=k panic=1' > '$base/qemu.log' 2>&1" || true
else echo QEMU_UNAVAILABLE; fi
echo BEFORE_CLEANUP; baseline
cleanup
trap - EXIT INT TERM
echo AFTER_CLEANUP; baseline
