#!/bin/bash
# Campaign guard: stops every rlab-* guest if production changes or the host runs low. Run as root.
# usage: guard.sh <production MainPID> <out file>
PID=$1; OUT=$2
while true; do
  now=$(systemctl show relay-pwa -p MainPID --value)
  code=$(curl -s -o /dev/null -m 3 -w %{http_code} http://127.0.0.1:4388/api/health)
  avail=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo)
  reason=
  [ "$now" = "$PID" ] || reason="production MainPID changed ($PID -> $now)"
  [ "$code" = 401 ] || reason="production health $code"
  [ "$avail" -ge 450 ] || reason="MemAvailable ${avail} MiB"
  if [ -n "$reason" ]; then
    echo "$(date -u +%FT%TZ) STOP: $reason" >> "$OUT"
    for u in $(systemctl list-units 'rlab-*' --no-legend --plain | awk '{print $1}'); do systemctl stop "$u"; done
    exit 0
  fi
  sleep 2
done
