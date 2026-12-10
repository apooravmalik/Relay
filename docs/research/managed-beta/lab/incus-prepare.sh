#!/bin/bash
# Runs as root in a bounded transient unit; package files must already be copied
# to the root-owned scratch directory. Installs no host packages.
set -euo pipefail
base=$1
cd "$base"
mkdir -p -m 700 root tmp
export TMPDIR="$base/tmp"
count=0
for deb in packages/*.deb; do
  [ -f "$deb" ] && [ ! -L "$deb" ]
  name=$(dpkg-deb -f "$deb" Package)
  version=$(dpkg-deb -f "$deb" Version)
  expected=$(apt-cache show "$name=$version" | awk '/^SHA256: / && !found {print $2; found=1}')
  actual=$(sha256sum "$deb" | awk '{print $1}')
  [ -n "$expected" ] && [ "$expected" = "$actual" ] || { echo "HASH_MISMATCH $name=$version"; exit 1; }
  printf '%s %s %s\n' "$name" "$version" "$actual"
  dpkg-deb -x "$deb" root
  count=$((count+1))
done
[ "$count" -eq 32 ]
chmod -R go-w root
printf 'VERIFIED_PACKAGES=%s\n' "$count"
