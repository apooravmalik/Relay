"""Render the VM helper's progress lines on the desktop.

The helper writes ``RELAY_PROGRESS {json}`` lines on stderr when it is called
with ``--progress``. This module turns them into a human-readable status on
stderr, or passes them through as JSON lines for tools. stdout (the command's
JSON result) is never touched.

Mode (environment variable ``RELAY_PROGRESS``, or ``relay pull --progress-json``):

* ``auto`` (default): a live, overwritten line when stderr is a terminal; on a
  pipe, one line per phase change and at most one every 10 seconds otherwise.
* ``json``: every progress record, re-serialised after validation, one per line
  on stderr, prefixed with ``RELAY_PROGRESS `` exactly as the helper sent it.
* ``off``: nothing.

Records are validated against a fixed schema (known phase names, numbers, a
32-hex transfer ID), so a helper cannot inject paths, contents or terminal
escape sequences through this channel.
"""
import json
import os
import re
import sys
import threading
import time

PREFIX = b'RELAY_PROGRESS '
PHASES = ('start', 'scan', 'fence', 'capture', 'stage', 'transfer', 'verify', 'publish', 'checkpoint', 'ack', 'done')
EVENTS = ('phase', 'progress', 'heartbeat', 'end')
NUMBERS = ('done', 'total', 'bytes', 'total_bytes', 'elapsed')
TRANSFER = re.compile(r'[0-9a-f]{32}')
PIPE_INTERVAL = 10.0
TTY_INTERVAL = 0.5


def mode():
    value = os.environ.get('RELAY_PROGRESS', 'auto').strip().lower()
    return value if value in ('auto', 'json', 'off') else 'auto'


def sanitize(record):
    """Keep only known keys with safe values; None if the record is unusable."""
    if not isinstance(record, dict) or record.get('phase') not in PHASES:
        return None
    clean = {'v': 1, 'phase': record['phase'], 'event': record.get('event') if record.get('event') in EVENTS else 'progress'}
    for key in NUMBERS:
        value = record.get(key)
        if isinstance(value, bool) or not isinstance(value, (int, float)) or value != value or value < 0 or value > 1e18:
            continue
        clean[key] = round(value, 1) if isinstance(value, float) else value
    transfer = record.get('transfer_id')
    if isinstance(transfer, str) and TRANSFER.fullmatch(transfer):
        clean['transfer_id'] = transfer
    return clean


def parse(line):
    if not line.startswith(PREFIX):
        return None
    try:
        return sanitize(json.loads(line[len(PREFIX):].decode('ascii')))
    except (ValueError, UnicodeDecodeError):
        return None


def size(value):
    value = float(value)
    for unit in ('B', 'KB', 'MB', 'GB', 'TB'):
        if value < 1024 or unit == 'TB':
            return ('%d %s' % (value, unit)) if unit == 'B' else ('%.1f %s' % (value, unit))
        value /= 1024


def clock(seconds):
    seconds = int(seconds)
    return '%d:%02d:%02d' % (seconds // 3600, seconds // 60 % 60, seconds % 60) if seconds >= 3600 else '%d:%02d' % (seconds // 60, seconds % 60)


def describe(record):
    parts = [record['phase']]
    if record.get('total'):
        parts.append('{:,}/{:,} files'.format(record.get('done', 0), record['total']))
    elif record.get('done'):
        parts.append('{:,} files'.format(record['done']))
    if record.get('bytes'):
        parts.append(size(record['bytes']) + (' of ' + size(record['total_bytes']) if record.get('total_bytes') else ''))
    if 'elapsed' in record:
        parts.append(clock(record['elapsed']))
    text = 'relay: ' + ', '.join(parts)
    if record.get('transfer_id'):
        text += ' (transfer ' + record['transfer_id'] + ')'
    return text


class Renderer:
    """Consumes helper stderr; remembers the last phase and transfer for summaries."""

    def __init__(self, stream=None, kind=None):
        self.stream = stream or sys.stderr
        self.kind = kind or mode()
        self.tty = hasattr(self.stream, 'isatty') and self.stream.isatty()
        self.last = None
        self.transfer_id = None
        self._shown_at = 0.0
        self._shown_phase = None
        self._live = False
        self._lock = threading.Lock()

    def feed(self, line):
        record = parse(line)
        if record is None:
            return False
        with self._lock:
            self.last = record
            self.transfer_id = record.get('transfer_id', self.transfer_id)
            if self.kind == 'off':
                return True
            if self.kind == 'json':
                self.stream.write('RELAY_PROGRESS ' + json.dumps(record, sort_keys=True, separators=(',', ':')) + '\n')
                self.stream.flush()
                return True
            now = time.monotonic()
            changed = record['phase'] != self._shown_phase
            if self.tty:
                if changed or now - self._shown_at >= TTY_INTERVAL:
                    self.stream.write('\r\x1b[K' + describe(record))
                    self.stream.flush()
                    self._live = True
                    self._shown_at, self._shown_phase = now, record['phase']
            elif changed or now - self._shown_at >= PIPE_INTERVAL:
                self.stream.write(describe(record) + '\n')
                self.stream.flush()
                self._shown_at, self._shown_phase = now, record['phase']
        return True

    def finish(self):
        with self._lock:
            if self._live:
                self.stream.write('\r\x1b[K')
                self.stream.flush()
                self._live = False


def failure_summary(transfer_id, resume, phase=None, resumable=True):
    """One-line error suffix naming the transfer and how to continue.

    resumable=False: the VM assigned a transfer ID but this computer recorded
    nothing for it, so the only way on is to retry the original command.
    """
    where = (' during ' + phase) if phase else ''
    if transfer_id and resumable:
        return 'Transfer %s stopped%s. Resume with: %s' % (transfer_id, where, resume)
    if transfer_id:
        return ('Transfer %s failed on the VM%s before this computer recorded it, so there is nothing to resume. '
                'Retry with: %s' % (transfer_id, where, resume))
    return 'No transfer ID was assigned yet%s. Retry with: %s' % (where, resume)
