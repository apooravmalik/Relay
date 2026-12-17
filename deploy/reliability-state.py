#!/usr/bin/env python3
"""Read-only drain gate and WAL-aware backup for an administrative release.

This does not stop a controller or release guards. Run the drain gate before
stopping the service and again with --backup-directory after it has stopped.
"""
import argparse
import datetime
import json
import os
from pathlib import Path
import sqlite3


def inspect_and_backup(database, *, require_drained=False, backup_directory=None):
    database = Path(database).resolve(strict=True)
    connection = sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=5)
    try:
        connection.execute('PRAGMA query_only=ON')
        # One read transaction: all counts describe the same committed snapshot.
        connection.execute('BEGIN')
        schema = connection.execute('PRAGMA user_version').fetchone()[0]
        if schema != 3:
            raise RuntimeError('Expected controller/helper session schema 3; inspect compatibility before release.')
        counts = {
            'pending_sessions': connection.execute("SELECT count(*) FROM sessions WHERE state NOT IN ('COMPLETED','FAILED','INTERRUPTED')").fetchone()[0],
            'workspace_guards': connection.execute('SELECT count(*) FROM workspace_guards').fetchone()[0],
            'active_handoffs': connection.execute("SELECT count(*) FROM handoff_guards WHERE state='ACTIVE'").fetchone()[0],
            'task_preview_records': connection.execute('SELECT count(*) FROM preview_ports').fetchone()[0],
        }
        connection.rollback()
        report = {'schema': schema, 'counts': counts, 'drained': not any(counts.values())}
        if (require_drained or backup_directory) and not report['drained']:
            raise RuntimeError('Release blocked: active/uncertain execution, handoff, or preview records remain. Use normal recovery; never delete records.')
        if backup_directory:
            directory = Path(backup_directory).resolve()
            directory.mkdir(parents=True, exist_ok=True, mode=0o700)
            timestamp = datetime.datetime.now(datetime.timezone.utc).strftime('%Y%m%dT%H%M%S.%fZ')
            target = directory / f'sessions-{timestamp}.sqlite'
            descriptor = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            os.close(descriptor)
            with sqlite3.connect(target) as destination:
                connection.backup(destination)
                if destination.execute('PRAGMA integrity_check').fetchone()[0] != 'ok':
                    raise RuntimeError('Backup integrity check failed; preserve state and do not deploy.')
            with target.open('rb') as snapshot:
                os.fsync(snapshot.fileno())
            directory_fd = os.open(directory, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(directory_fd)
            finally:
                os.close(directory_fd)
            report['backup'] = str(target)
            report['backup_integrity'] = 'ok'
        return report
    finally:
        connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--database', required=True)
    parser.add_argument('--require-drained', action='store_true')
    parser.add_argument('--backup-directory')
    args = parser.parse_args()
    try:
        print(json.dumps(inspect_and_backup(args.database, require_drained=args.require_drained,
                                           backup_directory=args.backup_directory)))
    except (OSError, sqlite3.Error, RuntimeError):
        # Do not print SQLite contents, paths from exception messages, or SQL.
        print(json.dumps({'error': 'Release gate failed: database missing/incompatible, execution or handoff not drained, preview reconciliation pending, or backup unavailable. Inspect through authorized recovery.'}))
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
