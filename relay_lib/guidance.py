"""Actionable next-step text for blocked or approval-gated transfers. Pure helpers, no network."""
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import tempfile

PARENT_HINT = '~/.local/share/relay/relay-repo'


def _digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True).encode()).hexdigest()


def unpaired_steps(workspace, project, vm):
    name = Path(project).name or 'NAME'
    pull = ('relay pull --workspace %s --into %s --name %s --vm %s --dry-run'
            % (workspace, PARENT_HINT, shlex.quote(name), shlex.quote(vm) if vm else 'ALIAS'))
    prepare = 'mkdir -p -m 700 ' + PARENT_HINT
    steps = [
        'Relay only pushes from a folder that was created by `relay pull --workspace ... --into`. This folder has no import receipt.',
        'First create the parent folder if it does not exist (relay will not create it for you): ' + prepare,
        'Safe next step (changes nothing): ' + pull,
        'Assisted pairing:',
        '  1. Run the command above without --dry-run (add --include-secrets only if env files should come along) to import the VM workspace into a paired copy.',
        '  2. Bring your local commits (git fetch / git pull from this folder) and any ignored files into the paired copy yourself.',
        '  3. In the paired copy run `relay push --workspace %s --project <paired copy> --dry-run`, review it, then push with --commit and --expect.' % workspace,
        'Relay will not forge a receipt or adopt this folder automatically.',
    ]
    return pull, steps, prepare


def fail_unpaired(args, reason, importer):
    project = getattr(args, 'project', None) or '.'
    pull, steps, prepare = unpaired_steps(getattr(args, 'workspace', 'WORKSPACE_ID'), project, getattr(args, 'vm', None))
    message = reason + '\n' + '\n'.join(steps)
    if getattr(args, 'json', False):
        import sys
        print(json.dumps({'schema_version': 1, 'error': 'push_failed', 'message': message, 'code': 'UNPAIRED',
                          'next_command': pull, 'prepare_command': prepare, 'steps': steps}), file=sys.stdout)
        return 1
    return importer.fail(args, 'push_failed', message)


def plan_components(direction, pair, local, cloud, policy):
    def side(item):
        return {'head': item['git'].get('head'), 'branch': item['git'].get('branch'), 'git': _digest(item['git']),
                'files': _digest(item['entries']), 'exclusions': _digest(item['exclusions'])}
    return {'direction': direction, 'checkpoint_id': pair['checkpoint_id'], 'local': side(local), 'vm': side(cloud), 'policy': policy}


def _plans_dir(pairfile):
    return Path(pairfile).with_suffix('.plans')


def store_plan(pairfile, plan_id, components):
    directory = _plans_dir(pairfile)
    directory.mkdir(mode=0o700, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=directory, prefix='.plan-')
    with os.fdopen(fd, 'w') as stream: json.dump(components, stream)
    os.chmod(tmp, 0o600)
    os.replace(tmp, directory / (plan_id + '.json'))


def explain_stale(pairfile, expected, current):
    """Name which approved inputs changed since the dry run that produced `expected`."""
    base = 'STALE_PREVIEW: endpoint state changed since that dry run.'
    if not re.fullmatch(r'[0-9a-f]{64}', expected or ''): return base + ' Review a new dry run.'
    try:
        old = json.loads((_plans_dir(pairfile) / (expected + '.json')).read_text())
    except (OSError, ValueError):
        return base + ' (The original plan inputs are not on record, so the changed input cannot be named.) Review a new dry run.'
    found = []
    if old.get('direction') != current['direction']: found.append('direction')
    if old.get('checkpoint_id') != current['checkpoint_id']: found.append('receipt/checkpoint (a transfer or recovery completed since)')
    if old.get('policy') != current['policy']: found.append('policy (.relayignore digest)')
    for side, label in (('local', 'this computer'), ('vm', 'the VM')):
        a, b = old.get(side, {}), current[side]
        if a.get('head') != b['head']: found.append('HEAD on %s (%s -> %s)' % (label, (a.get('head') or '?')[:12], (b['head'] or '?')[:12]))
        elif a.get('git') != b['git']: found.append('Git branch/index on %s' % label)
        if a.get('files') != b['files']: found.append('file set on %s' % label)
        if a.get('exclusions') != b['exclusions']: found.append('excluded files on %s' % label)
    return base + ' Changed: ' + ('; '.join(found) if found else 'unknown input') + '. Review a new dry run.'


def approval_summary(direction, pair, source_head, head_changed, selected, policy, dest, vm):
    return {'direction': direction, 'commit': source_head, 'commit_required': head_changed, 'commit_approved': selected == source_head,
            'from_head': pair['git'].get('head'), 'checkpoint_id': pair['checkpoint_id'], 'policy': policy,
            'destination': {'vm': vm, 'workspace_id': pair['workspace_id'],
                            'path': pair['source_path'] if direction == 'push' else str(dest)}}


def next_command(direction, args, dest, plan_id, source_head, head_changed):
    parts = ['relay', direction, '--workspace', args.workspace]
    parts += ['--project', str(dest)] if direction == 'push' else ['--into', str(dest), '--update']
    if head_changed: parts += ['--commit', source_head]
    parts += ['--expect', plan_id, '--vm', args.vm]
    return ' '.join(shlex.quote(p) for p in parts)


def human_summary(plan, command):
    a = plan['approval']
    lines = ['Approval summary (%s):' % a['direction'],
             '  commit:      %s%s' % (a['commit'], '' if a['commit_required'] else ' (unchanged, no commit approval needed)'),
             '  from HEAD:   %s' % a['from_head'],
             '  checkpoint:  %s' % a['checkpoint_id'],
             '  policy:      checkpoint=%s pc=%s vm=%s' % tuple((plan['policy'].get(k) or 'none')[:12] for k in ('checkpoint', 'local', 'vm')),
             '  destination: %s on VM %s (workspace %s)' % (a['destination']['path'], a['destination']['vm'], a['destination']['workspace_id']),
             '  plan id:     %s' % plan['plan_id']]
    other = [b for b in plan['blockers'] if not b.startswith('COMMIT_APPROVAL_REQUIRED')]
    if other:
        lines.append('Blocked by: ' + '; '.join(b.split(':')[0] for b in other) + '. Resolve these first (see "blockers"); then re-run the dry run.')
    else:
        lines.append('To approve exactly this plan, run: ' + command)
    return '\n'.join(lines)
