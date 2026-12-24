"""Synthetic workspace fixtures and inventories for the M1.2 acceptance harness.

Everything here is synthetic: dummy env values, random bytes, generated
"dependencies". The code strings are executed with ``python3 -I -c`` on the
peer (through ``podman exec``) and on the desktop, so they only use the
standard library and take their parameters from argv.
"""

# Builds a Git or plain workspace. argv: kind path node_modules_files large_mib
BUILD = r'''
import json, os, random, subprocess, sys
from pathlib import Path
kind, root, deps, large_mib = sys.argv[1], Path(sys.argv[2]), int(sys.argv[3]), int(sys.argv[4])
rng = random.Random(1223)
root.mkdir(parents=True)
def w(rel, data, mode=None):
    p = root / rel
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_bytes(data if isinstance(data, bytes) else data.encode())
    if mode is not None: os.chmod(p, mode)
def git(*a):
    subprocess.run(['git', '-C', str(root), '-c', 'user.name=Relay Fixture', '-c', 'user.email=fixture@example.invalid',
                    '-c', 'init.defaultBranch=main', *a], check=True, stdout=subprocess.DEVNULL)
# Thousands of excluded dependency files (built-in exclusion: node_modules).
per = 40
for i in range(deps):
    w('node_modules/pkg-%04d/lib/f%02d.js' % (i // per, i % per), 'module.exports = %d;\n' % i)
# A large non-excluded file (incompressible, so wire bytes are honest).
big = root / ('data/model.bin' if kind == 'git' else 'media/big.bin')
big.parent.mkdir(parents=True, exist_ok=True)
with open(big, 'wb') as f:
    for _ in range(large_mib):
        f.write(rng.randbytes(1 << 20))
# Nested ignored dummy assets (git-ignored, NOT Relay-excluded: they must transfer).
for a in range(3):
    for b in range(4):
        for c in range(5):
            w('assets/generated/scene-%d/shot-%d/frame-%03d.png' % (a, b, c), b'\x89PNG\r\n\x1a\n' + rng.randbytes(2048))
# Synthetic env markers (dummy values) and a protect rule.
w('.env', 'API_TOKEN=dummy-synthetic-value-0001\nDB_URL=sqlite:///dummy.db\n')
w('.env.local', 'API_TOKEN=dummy-synthetic-value-0002\n')
w('.env.example', 'API_TOKEN=\n')
w('config/credentials.json', '{"client_secret": "dummy-synthetic-value-0003"}\n')
# .relayignore: excluded local-only files are preserved per side.
w('.relayignore', 'exclude local-only.db\nexclude cache-local\nprotect config/credentials.json\n')
w('local-only.db', b'peer-only synthetic bytes\n')
w('cache-local/blob.tmp', rng.randbytes(4096))
w('__pycache__/x.cpython-312.pyc', rng.randbytes(512))
if kind == 'plain':
    w('index.html', '<h1>plain site</h1>\n')
    w('run.sh', '#!/bin/sh\necho run\n', 0o755)
    w('private/notes.txt', 'owner only\n', 0o600)
    w('docs/a.md', 'a\n'); w('docs/b.md', 'b\n')
    for i in range(30): w('pages/p%02d.html' % i, '<p>%d</p>\n' % i)
    print(json.dumps({'root': str(root)})); sys.exit(0)
w('.gitignore', 'node_modules/\n.env\n.env.*\n!.env.example\nassets/generated/\nlocal-only.db\ncache-local/\n__pycache__/\n*.log\n')
w('README.md', '# acme-app\n\nSynthetic fixture.\n')
w('src/app.py', 'def main():\n    return "v1"\n')
w('src/util.py', 'def helper():\n    return 1\n')
w('docs/old.md', 'to be deleted (staged)\n')
w('docs/unstaged-gone.md', 'to be deleted (unstaged)\n')
w('scripts/build.sh', '#!/bin/sh\necho build\n', 0o644)
w('config/settings.json', '{"mode": "dev"}\n')
w('.env.example', 'API_TOKEN=\n')
git('init', '-q')
git('add', '-A')
git('commit', '-qm', 'c1: initial')
for i in range(40): w('src/pkg/mod_%02d.py' % i, 'VALUE = %d\n' % i)
git('add', '-A'); git('commit', '-qm', 'c2: package modules')
w('src/app.py', 'def main():\n    return "v2"\n')
git('add', '-A'); git('commit', '-qm', 'c3: v2')
git('branch', 'feature/side')
git('tag', 'v0.1')
# Dirty state on top of HEAD.
w('bin/blob.dat', bytes(range(256)) * 1200 + b'\x00' * 4096); git('add', 'bin/blob.dat')      # staged binary blob
w('README.md', '# acme-app\n\nSynthetic fixture.\nmodified, unstaged\n')                       # modified tracked
w('src/app.py', 'def main():\n    return "v3-staged"\n'); git('add', 'src/app.py')
w('src/app.py', 'def main():\n    return "v3-working"\n')                                     # staged + unstaged
w('notes/todo.txt', 'untracked todo\n'); w('notes/ideas.md', 'untracked ideas\n')           # untracked
git('rm', '-q', 'docs/old.md')                                                                # staged deletion
os.unlink(root / 'docs/unstaged-gone.md')                                                     # unstaged deletion
git('mv', 'src/util.py', 'src/helpers.py')                                                    # staged rename
os.chmod(root / 'scripts/build.sh', 0o755)                                                    # unstaged mode change
print(json.dumps({'root': str(root)}))
'''

# Inventory of a tree. argv: root. Built-in excluded directories are
# aggregated (count, bytes); every other regular file is listed with size,
# permission bits and sha256. The Relay classification here is independent of
# relay_lib: built-in excluded directory names, the fixture's simple
# .relayignore rules and the documented sensitive-name rules.
INVENTORY = r'''
import fnmatch, hashlib, json, os, stat, sys
root = sys.argv[1]
BUILTIN = {'.git', 'node_modules', '.venv', 'venv', '__pycache__', '.cache'}
rules = []
try:
    for line in open(os.path.join(root, '.relayignore'), encoding='utf-8'):
        parts = line.split()
        if len(parts) == 2 and parts[0] in ('exclude', 'protect'): rules.append(tuple(parts))
except OSError:
    pass
def matches(rel, pattern):
    parts = rel.split('/')
    if '/' not in pattern: return any(fnmatch.fnmatchcase(p, pattern) for p in parts)
    return fnmatch.fnmatchcase(rel, pattern) or any(fnmatch.fnmatchcase('/'.join(parts[:n]), pattern) for n in range(1, len(parts)))
def classify(rel):
    parts = rel.split('/')
    if any(p.lower() in BUILTIN for p in parts[:-1]): return 'builtin_excluded'
    if rel == '.relayignore': return 'transfer'
    kinds = {k for k, p in rules if matches(rel, p)}
    if 'exclude' in kinds: return 'relay_excluded'
    name = parts[-1].lower()
    if 'protect' in kinds or name == '.env' or name.startswith('.env.') or name.endswith(('.pem', '.key', '.p12', '.pfx')) or name.startswith('id_'):
        return 'protect'
    return 'transfer'
files, aggregate, dirs = {}, {}, []
for cur, dnames, fnames in os.walk(root):
    dnames.sort()
    rel_dir = os.path.relpath(cur, root)
    if rel_dir != '.': dirs.append(rel_dir)
    for name in sorted(fnames):
        path = os.path.join(cur, name)
        rel = os.path.relpath(path, root)
        st = os.lstat(path)
        cls = classify(rel)
        if cls == 'builtin_excluded':
            top = next(p for p in rel.split('/')[:-1] if p.lower() in BUILTIN)
            key = rel.split(top + '/', 1)[0] + top
            item = aggregate.setdefault(key, {'files': 0, 'bytes': 0})
            item['files'] += 1; item['bytes'] += st.st_size
            continue
        if not stat.S_ISREG(st.st_mode):
            files[rel] = {'class': 'special'}; continue
        h = hashlib.sha256()
        with open(path, 'rb') as f:
            for chunk in iter(lambda: f.read(1 << 20), b''): h.update(chunk)
        files[rel] = {'class': cls, 'size': st.st_size, 'mode': '%o' % stat.S_IMODE(st.st_mode), 'sha256': h.hexdigest()}
print(json.dumps({'root': root, 'files': files, 'builtin_excluded': aggregate, 'directories': len(dirs)}, sort_keys=True))
'''

# Git state of a repository. argv: root
GIT_STATE = r'''
import hashlib, json, subprocess, sys
root = sys.argv[1]
def g(*a):
    return subprocess.run(['git', '-C', root, *a], capture_output=True, check=True).stdout
def h(b): return hashlib.sha256(b).hexdigest()
state = {
  'head': g('rev-parse', 'HEAD').decode().strip(),
  'branch': subprocess.run(['git', '-C', root, 'symbolic-ref', '-q', 'HEAD'], capture_output=True).stdout.decode().strip(),
  'refs': dict(line.split(' ', 1)[::-1] for line in g('for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads', 'refs/tags').decode().splitlines()),
  'all_refs': sorted(line.split(' ', 1)[1] for line in g('for-each-ref', '--format=%(objectname) %(refname)').decode().splitlines()),
  'history': g('log', '--format=%H %T %P', 'HEAD').decode().split('\n')[:-1],
  'index': g('ls-files', '-s').decode().splitlines(),
  # Version-stable forms: --binary patches embed zlib output that differs between
  # Git builds, so compare raw records and --text patches instead.
  'staged_raw': g('diff-index', '--cached', '--no-abbrev', '--no-renames', 'HEAD').decode().splitlines(),
  'staged_patch_sha256': h(g('diff', '--cached', '--text', '--full-index', '--no-renames')),
  # Porcelain diff refreshes stat data in memory (plumbing diff-files would report
  # stat-only differences) and, unlike status, never rewrites the index.
  'unstaged_raw': g('diff', '--raw', '--no-abbrev', '--no-renames').decode().splitlines(),
  'unstaged_patch_sha256': h(g('diff', '--text', '--full-index', '--no-renames')),
  'unstaged_files': g('diff', '--name-status').decode().splitlines(),
  'staged_files': g('diff', '--cached', '--name-status', '-M').decode().splitlines(),
  'untracked': g('ls-files', '--others', '--exclude-standard').decode().splitlines(),
}
print(json.dumps(state, sort_keys=True))
'''


def compare(source, dest, include_secrets=True, dest_only_allowed=()):
    """No source file silently omitted; nothing excluded leaked; bytes, sizes and modes equal."""
    expected = {p: r for p, r in source['files'].items()
                if r['class'] == 'transfer' or (r['class'] == 'protect' and include_secrets)}
    report = {'expected_files': len(expected), 'dest_files': len(dest['files']), 'missing': [], 'content_mismatch': [],
              'size_mismatch': [], 'mode_mismatch': [], 'unexpected': [], 'excluded_leaked': [], 'secrets_leaked': []}
    for path, rec in sorted(expected.items()):
        got = dest['files'].get(path)
        if got is None: report['missing'].append(path); continue
        if got.get('sha256') != rec['sha256']: report['content_mismatch'].append(path)
        if got.get('size') != rec['size']: report['size_mismatch'].append(path)
        if got.get('mode') != rec['mode']: report['mode_mismatch'].append({'path': path, 'source': rec['mode'], 'dest': got.get('mode')})
    for path, rec in sorted(dest['files'].items()):
        if path in expected or path in dest_only_allowed: continue
        src = source['files'].get(path)
        if rec.get('class') == 'relay_excluded' and not (src and src.get('sha256') == rec.get('sha256')):
            continue  # each side keeps its own .relayignore-excluded files
        if src and src['class'] == 'relay_excluded' and src.get('sha256') == rec.get('sha256'):
            report['excluded_leaked'].append(path)
        elif src and src['class'] == 'protect':
            report['secrets_leaked'].append(path)
        else:
            report['unexpected'].append(path)
    for key in source['builtin_excluded']:
        if key in dest['builtin_excluded'] and not key.endswith('.git'):
            report['excluded_leaked'].append(key + '/ (%d files)' % dest['builtin_excluded'][key]['files'])
    report['ok'] = not any(report[k] for k in ('missing', 'content_mismatch', 'size_mismatch', 'mode_mismatch',
                                               'unexpected', 'excluded_leaked', 'secrets_leaked'))
    return report
