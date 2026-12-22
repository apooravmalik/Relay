#!/usr/bin/env python3
"""Disposable SSH peer for Relay handoff acceptance (rootless podman).

The peer stands in for a Relay VM: an OpenSSH server in a throwaway container,
with python3, git, rsync and age, one unprivileged account (``relay``) and a
loopback-only published port. It is never a live guest.

Why a container and not a user-mode sshd on the desktop:

* the peer gets its own uid, HOME, /tmp, process table and filesystem, so the
  VM helper cannot touch desktop state and process cleanup is by container;
* per-container ``nofile`` limits (``--ulimit nofile=1024:524288``) reproduce the
  incident VM's soft 1024 limit without changing the desktop's limits;
* a size-capped tmpfs gives a safe disk-full case, host keys can be replaced
  and restored, and ``podman exec`` provides out-of-band writers and probes.

Per-session knobs (applied by the ForceCommand wrapper, then the original
command runs through ``bash -c`` exactly as sshd would):

  PEER_NOFILE_SOFT / PEER_NOFILE_HARD   lower the session's RLIMIT_NOFILE
  PEER_HOME                             run the session with another HOME

They live in /etc/relay-peer/session.env (root-owned, written with
``podman exec``). The wrapper records each session's effective limits in
/var/log/relay-peer/sessions.log (no command text beyond a short prefix).

Usage (all state under --scratch; the container is addressed only by --name):

  scripts/acceptance/peer.py up   --scratch DIR [--name relay-m12-peer]
  scripts/acceptance/peer.py down --scratch DIR [--name relay-m12-peer]
  scripts/acceptance/peer.py info --scratch DIR
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import shlex
import subprocess
import sys
import time

IMAGE = 'localhost/relay-acceptance-peer:1'
BASE_IMAGE = 'docker.io/library/python:3.12-slim'
DEFAULT_NAME = 'relay-m12-peer'
USER = 'relay'

CONTAINERFILE = f"""\
FROM {BASE_IMAGE}
RUN apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends \\
      openssh-server openssh-client git rsync age procps util-linux sqlite3 lsof >/dev/null \\
 && rm -rf /var/lib/apt/lists/*
RUN useradd -m -s /bin/bash -u 1000 {USER} && usermod -p '*' {USER} \\
 && mkdir -p /run/sshd /etc/relay-peer /var/log/relay-peer /opt/relay/releases \\
 && chown {USER} /var/log/relay-peer && touch /etc/relay-peer/session.env \\
 && rm -f /etc/ssh/ssh_host_*
COPY relay-peer-shell /usr/local/sbin/relay-peer-shell
COPY relay-peer.conf /etc/ssh/sshd_config.d/00-relay-peer.conf
RUN chmod 0755 /usr/local/sbin/relay-peer-shell && chmod 0644 /etc/ssh/sshd_config.d/00-relay-peer.conf
EXPOSE 2222
CMD ["/bin/sh", "-c", "ssh-keygen -A >/dev/null && exec /usr/sbin/sshd -D -e"]
"""

SSHD_CONFIG = f"""\
Port 2222
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin no
UsePAM no
AllowUsers {USER}
AuthorizedKeysFile /etc/relay-peer/authorized_keys
ForceCommand /usr/local/sbin/relay-peer-shell
MaxSessions 64
MaxStartups 64:30:128
ClientAliveInterval 15
"""

PEER_SHELL = r"""#!/bin/bash
# Apply per-session knobs, then run the client's command the way sshd does.
PEER_NOFILE_SOFT= PEER_NOFILE_HARD= PEER_HOME=
if [ -r /etc/relay-peer/session.env ]; then . /etc/relay-peer/session.env; fi
if [ -n "$PEER_NOFILE_SOFT" ]; then ulimit -Sn "$PEER_NOFILE_SOFT" || exit 97; fi
if [ -n "$PEER_NOFILE_HARD" ]; then ulimit -Hn "$PEER_NOFILE_HARD" || exit 97; fi
if [ -n "$PEER_HOME" ]; then export HOME="$PEER_HOME"; cd "$HOME" || exit 97; fi
cmd=${SSH_ORIGINAL_COMMAND:-<login>}
printf '%s soft=%s hard=%s home=%s cmd=%q\n' "$(date -u +%FT%T)" "$(ulimit -Sn)" "$(ulimit -Hn)" "$HOME" \
  "${cmd:0:40}" >> /var/log/relay-peer/sessions.log 2>/dev/null
unset PEER_NOFILE_SOFT PEER_NOFILE_HARD PEER_HOME
if [ -n "$SSH_ORIGINAL_COMMAND" ]; then exec /bin/bash -c "$SSH_ORIGINAL_COMMAND"; fi
exec /bin/bash -l
"""


def run(args, check=True, **kwargs):
    kwargs.setdefault('capture_output', True)
    kwargs.setdefault('text', True)
    done = subprocess.run(args, **kwargs)
    if check and done.returncode:
        raise RuntimeError('command failed (%d): %s\n%s%s' % (done.returncode, shlex.join(map(str, args)),
                                                            done.stdout or '', done.stderr or ''))
    return done


class Peer:
    def __init__(self, scratch, name=DEFAULT_NAME):
        self.scratch = Path(scratch).resolve()
        self.name = name
        self.dir = self.scratch / 'peer'
        self.key = self.dir / 'id_ed25519'
        self.info_file = self.dir / 'info.json'

    # ---------------------------------------------------------------- lifecycle
    def build(self):
        context = self.dir / 'image'
        context.mkdir(parents=True, exist_ok=True)
        (context / 'Containerfile').write_text(CONTAINERFILE)
        (context / 'relay-peer.conf').write_text(SSHD_CONFIG)
        (context / 'relay-peer-shell').write_text(PEER_SHELL)
        digest = hashlib.sha256((CONTAINERFILE + SSHD_CONFIG + PEER_SHELL).encode()).hexdigest()[:12]
        tag = IMAGE + '-' + digest
        if run(['podman', 'image', 'exists', tag], check=False).returncode:
            run(['podman', 'build', '-q', '-t', tag, '-f', str(context / 'Containerfile'), str(context)], timeout=900)
        return tag

    def up(self, small_tmpfs_mb=24):
        self.dir.mkdir(parents=True, exist_ok=True)
        os.chmod(self.dir, 0o700)
        if run(['podman', 'container', 'exists', self.name], check=False).returncode == 0:
            raise RuntimeError('container %s already exists; run down first' % self.name)
        tag = self.build()
        if not self.key.exists():
            run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-C', 'relay-acceptance', '-f', str(self.key)])
        run(['podman', 'run', '-d', '--name', self.name, '--hostname', 'relay-peer',
             '--label', 'relay.acceptance=m12', '-p', '127.0.0.1::2222',
             '--ulimit', 'nofile=1024:524288',
             '--mount', 'type=tmpfs,destination=/srv/small,tmpfs-size=%dm,tmpfs-mode=1777' % small_tmpfs_mb,
             tag])
        pub = (self.key.with_suffix('.pub')).read_text()
        self.root_sh('cat > /etc/relay-peer/authorized_keys && chmod 0644 /etc/relay-peer/authorized_keys', input=pub)
        port = None
        for _ in range(50):
            out = run(['podman', 'port', self.name, '2222/tcp'], check=False).stdout.strip()
            if out:
                port = int(out.splitlines()[0].rsplit(':', 1)[1])
                if run(['ssh-keyscan', '-T', '2', '-p', str(port), '-t', 'ed25519', '127.0.0.1'], check=False).stdout.strip():
                    break
            time.sleep(0.2)
        if not port:
            raise RuntimeError('peer did not publish its SSH port')
        info = {'name': self.name, 'image': tag, 'host': '127.0.0.1', 'port': port, 'user': USER,
                'identity': str(self.key), 'fingerprint': self.host_fingerprint(),
                'started': time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())}
        self.info_file.write_text(json.dumps(info, indent=2))
        return info

    def down(self):
        # Only the container this harness created, by its own name.
        if run(['podman', 'container', 'exists', self.name], check=False).returncode == 0:
            run(['podman', 'rm', '-f', '-t', '2', self.name], check=False)
        return {'removed': self.name}

    def info(self):
        return json.loads(self.info_file.read_text())

    # ---------------------------------------------------------------- probes
    def host_fingerprint(self):
        key = self.root_sh('cat /etc/ssh/ssh_host_ed25519_key.pub').stdout.split()
        blob = base64.b64decode(key[1])
        return 'SHA256:' + base64.b64encode(hashlib.sha256(blob).digest()).decode().rstrip('=')

    def root_sh(self, script, check=True, input=None, timeout=300):
        return run(['podman', 'exec', '-i', self.name, '/bin/sh', '-c', script], check=check, input=input, timeout=timeout)

    def user_sh(self, script, check=True, input=None, timeout=600, home=None):
        env = ['--env', 'HOME=' + (home or '/home/' + USER)]
        return run(['podman', 'exec', '-i', '--user', USER, '--workdir', '/home/' + USER, *env, self.name,
                    '/bin/bash', '-c', script], check=check, input=input, timeout=timeout)

    def user_py(self, code, *args, check=True, timeout=600, home=None):
        return self.user_sh('python3 -c ' + shlex.quote(code) + ''.join(' ' + shlex.quote(str(a)) for a in args),
                            check=check, timeout=timeout, home=home)

    def user_popen(self, script, home=None):
        return subprocess.Popen(['podman', 'exec', '-i', '--user', USER, '--env', 'HOME=' + (home or '/home/' + USER),
                                 self.name, '/bin/bash', '-c', script],
                                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)

    def session(self, soft=None, hard=None, home=None):
        """Set the knobs the ForceCommand wrapper applies to new SSH sessions."""
        lines = []
        if soft: lines.append('PEER_NOFILE_SOFT=%d' % int(soft))
        if hard: lines.append('PEER_NOFILE_HARD=%d' % int(hard))
        if home:
            if not home.startswith('/') or any(c in home for c in ' \n\'"$`\\'):
                raise ValueError('unsafe peer home')
            lines.append('PEER_HOME=' + home)
        self.root_sh('cat > /etc/relay-peer/session.env', input='\n'.join(lines) + ('\n' if lines else ''))

    def cpu_max(self):
        """The container cgroup's cpu.max as (quota, period)."""
        path = run(['podman', 'inspect', self.name, '--format', '{{.State.CgroupPath}}']).stdout.strip()
        return tuple(Path('/sys/fs/cgroup' + path, 'cpu.max').read_text().split())

    def rotate_host_key(self):
        """Replace the host keys (keeping a copy) and make sshd reload them."""
        self.root_sh('mkdir -p /root/hostkeys.saved && cp -p /etc/ssh/ssh_host_* /root/hostkeys.saved/ '
                     '&& rm -f /etc/ssh/ssh_host_* && ssh-keygen -A >/dev/null && kill -HUP 1')
        time.sleep(1.0)

    def restore_host_key(self):
        self.root_sh('cp -p /root/hostkeys.saved/ssh_host_* /etc/ssh/ && kill -HUP 1')
        time.sleep(1.0)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    parser.add_argument('action', choices=('up', 'down', 'info', 'build'))
    parser.add_argument('--scratch', required=True)
    parser.add_argument('--name', default=DEFAULT_NAME)
    args = parser.parse_args(argv)
    peer = Peer(args.scratch, args.name)
    result = {'up': peer.up, 'down': peer.down, 'info': peer.info, 'build': lambda: {'image': peer.build()}}[args.action]()
    print(json.dumps(result, indent=2))


if __name__ == '__main__':
    sys.exit(main())
