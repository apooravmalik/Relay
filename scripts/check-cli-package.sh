#!/usr/bin/env bash
# Exercise the packed CLI from outside the checkout without registry access.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/relay package.XXXXXX")
trap 'rm -rf "$tmp"' EXIT
npm pack "$root" --offline --ignore-scripts --cache "$tmp/cache" --pack-destination "$tmp" --json > "$tmp/pack.json"
archive=$(python3 - "$tmp/pack.json" "$tmp" "$root/package.json" <<'PY'
import json, pathlib, sys, tarfile
info = json.loads(pathlib.Path(sys.argv[1]).read_text())[0]
archive = pathlib.Path(sys.argv[2]) / info['filename']
allowed = {'package/package.json', 'package/README.md'}
allowed.update('package/' + path for path in json.loads(pathlib.Path(sys.argv[3]).read_text())['files'])
with tarfile.open(archive) as tar:
    assert set(tar.getnames()) == allowed, 'unexpected package contents'
print(archive)
PY
)
npm install --global --offline --ignore-scripts --cache "$tmp/cache" --prefix "$tmp/install prefix" "$archive" >/dev/null
cd "$tmp"
export PATH="$tmp/install prefix/bin:$PATH"
cli="$tmp/install prefix/bin/relay"
[[ $(command -v relay) == "$cli" ]]
[[ $("$cli" --version) == "$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["version"])' "$root/package.json")" ]]
"$cli" --help >/dev/null
"$cli" push --workspace test --help >/dev/null
"$cli" pull --workspace test --help >/dev/null
"$cli" workspaces --help >/dev/null
"$cli" artifacts --help >/dev/null
"$cli" merge --help >/dev/null
"$cli" preflight --help >/dev/null
"$cli" setup-host --help >/dev/null
ln -s "$cli" 'absolute link'
ln -s 'absolute link' 'relative link'
[[ $(./'relative link' --version) == $("$cli" --version) ]]
./'relative link' merge --help >/dev/null
printf 'CLI package smoke test passed\n'
