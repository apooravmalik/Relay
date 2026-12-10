#!/bin/bash
set -u
unit=$1
pid=$2
restarts=$3
oom=$4
low=0
for ((i=0;i<210;i++)); do
  sleep 1
  reason=''
  avail=$(awk '/MemAvailable/ {print $2}' /proc/meminfo)
  [ "$avail" -lt 1310720 ] && low=$((low+1)) || low=0
  [ "$avail" -lt 1048576 ] && reason=memory_critical
  [ "$low" -ge 3 ] && reason=memory_low
  [ "$(df -Pm /tmp | awk 'NR==2 {print $4}')" -lt 10240 ] && reason=disk_low
  [ "$(awk '/^oom_kill / {print $2}' /proc/vmstat)" != "$oom" ] && reason=oom_kill
  [ "$(systemctl show relay-pwa.service -p MainPID --value)" != "$pid" ] && reason=controller_pid
  [ "$(systemctl show relay-pwa.service -p NRestarts --value)" != "$restarts" ] && reason=controller_restart
  [ "$(curl -s -o /dev/null -w '%{http_code}' --max-time 2 http://127.0.0.1:4388/api/health)" != 401 ] && reason=controller_health
  awk '/^some / {split($2,a,"="); if (a[2] > 80) exit 1}' /proc/pressure/cpu || reason=cpu_pressure
  awk '/^some / {split($2,a,"="); if (a[2] > 10) exit 1}' /proc/pressure/memory /proc/pressure/io || reason=memory_or_io_pressure
  if [ -n "$reason" ]; then echo "WATCHDOG_STOP $reason"; systemctl stop "$unit"; exit 1; fi
done
echo WATCHDOG_DEADLINE
systemctl stop "$unit"
