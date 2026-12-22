#!/usr/bin/env bash
# Exercise the packed CLI from outside the checkout without registry access.
set -euo pipefail
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
tmp=$(mktemp -d "${TMPDIR:-/tmp}/relay package.XXXXXX")
trap 'rm -rf "$tmp"' EXIT

# Stage the shipped files and generate the release manifest there, so packing
# never writes into the checkout. (A plain `npm pack` runs the same generator
# through the prepack script.)
stage="$tmp/stage"
python3 - "$root" "$stage" <<'PY'
import json, pathlib, shutil, sys
root, stage = pathlib.Path(sys.argv[1]), pathlib.Path(sys.argv[2])
names = ['package.json', 'README.md'] + [n for n in json.loads((root / 'package.json').read_text())['files'] if n != 'release-manifest.json']
for name in names:
    (stage / name).parent.mkdir(parents=True, exist_ok=True)
    shutil.copy2(root / name, stage / name)
PY
python3 "$stage/relay_lib/helper_release.py" manifest --root "$stage" --source "$root" --out "$stage/release-manifest.json"

npm pack "$stage" --offline --ignore-scripts --cache "$tmp/cache" --pack-destination "$tmp" --json > "$tmp/pack.json"
archive=$(python3 - "$tmp/pack.json" "$tmp" "$root/package.json" <<'PY'
import json, pathlib, sys, tarfile
info = json.loads(pathlib.Path(sys.argv[1]).read_text())[0]
archive = pathlib.Path(sys.argv[2]) / info['filename']
allowed = {'package/package.json', 'package/README.md'}
allowed.update('package/' + path for path in json.loads(pathlib.Path(sys.argv[3]).read_text())['files'])
with tarfile.open(archive) as tar:
    assert set(tar.getnames()) == allowed, 'unexpected package contents: %s' % sorted(set(tar.getnames()) ^ allowed)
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
"$cli" setup-host --upgrade-helper /x --help >/dev/null
ln -s "$cli" 'absolute link'
ln -s 'absolute link' 'relative link'
[[ $(./'relative link' --version) == $("$cli" --version) ]]
./'relative link' merge --help >/dev/null

# The packed helper: its identity must match the manifest generated at pack
# time, and the issue #39 regression must pass through the packed entry point
# and the packed relay_lib (not a checkout copy or an ad hoc wrapper).
package=$(cd "$(dirname "$(readlink -f "$cli")")" && pwd -P)
helper="$package/deploy/relay-handoff"
[[ -x "$helper" ]]
python3 - "$helper" "$(git -C "$root" rev-parse HEAD)" <<'PY'
import json, subprocess, sys
helper, head = sys.argv[1], sys.argv[2]
identity = json.loads(subprocess.run([helper, '_', 'version'], capture_output=True, check=True).stdout)
release = identity['release']
assert identity['helper_protocol'] >= 2 and not identity['embedded'], identity
assert release['integrity'] == 'verified', release
assert release['git_sha'] == head, release
health = json.loads(subprocess.run([helper, '_', 'selftest'], capture_output=True, check=True).stdout)
assert health['status'] == 'ok' and health['checks']['hash_staged_blob'] == 'ok', health
PY
mkdir "$tmp/packed-tests"
cp "$root/relay_lib/test_hash_staged_blob.py" "$tmp/packed-tests/"
PYTHONPATH="$package" RELAY_EXPECT_HELPER_ROOT="$package" RELAY_PACKED_HELPER="$helper" \
  python3 -m unittest discover -s "$tmp/packed-tests" -p 'test_hash_staged_blob.py' 2>"$tmp/packed-tests.log" \
  || { cat "$tmp/packed-tests.log" >&2; exit 1; }
printf 'CLI package smoke test passed\n'
