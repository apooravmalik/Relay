import importlib.util
from pathlib import Path
import sqlite3
import tempfile
import unittest

spec = importlib.util.spec_from_file_location('reliability_release', Path(__file__).resolve().parents[1] / 'deploy/reliability-state.py')
release = importlib.util.module_from_spec(spec)
spec.loader.exec_module(release)


class ReliabilityReleaseTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.database = self.root / 'sessions.sqlite'
        self.writer = sqlite3.connect(self.database)
        self.addCleanup(self.writer.close)
        self.writer.executescript('''
            PRAGMA journal_mode=WAL;
            PRAGMA user_version=3;
            CREATE TABLE sessions(state TEXT);
            CREATE TABLE workspace_guards(session_id TEXT);
            CREATE TABLE handoff_guards(state TEXT);
            CREATE TABLE preview_ports(port INTEGER);
        ''')

    def test_wal_backup_preserves_committed_rows_and_source(self):
        self.writer.execute("INSERT INTO sessions VALUES('COMPLETED')")
        self.writer.commit()
        report = release.inspect_and_backup(self.database, require_drained=True, backup_directory=self.root / 'backup')
        self.assertTrue(report['drained'])
        snapshot = Path(report['backup'])
        self.assertEqual(snapshot.stat().st_mode & 0o777, 0o600)
        with sqlite3.connect(snapshot) as backed_up:
            self.assertEqual(backed_up.execute('SELECT * FROM sessions').fetchall(), [('COMPLETED',)])
        self.assertEqual(self.writer.execute('SELECT * FROM sessions').fetchall(), [('COMPLETED',)])

    def test_each_guard_blocks_release_and_backup(self):
        for table, value in [('sessions', 'UNCERTAIN'), ('workspace_guards', 'session'), ('handoff_guards', 'ACTIVE'), ('preview_ports', 3051)]:
            with self.subTest(table=table):
                self.writer.execute(f'INSERT INTO {table} VALUES(?)', (value,))
                self.writer.commit()
                self.assertFalse(release.inspect_and_backup(self.database)['drained'])
                with self.assertRaises(RuntimeError):
                    release.inspect_and_backup(self.database, require_drained=True)
                with self.assertRaises(RuntimeError):
                    release.inspect_and_backup(self.database, backup_directory=self.root / 'backup')
                self.writer.execute(f'DELETE FROM {table}')
                self.writer.commit()
        self.assertFalse((self.root / 'backup').exists())

    def test_missing_or_incompatible_database_fails_closed(self):
        with self.assertRaises(FileNotFoundError):
            release.inspect_and_backup(self.root / 'missing.sqlite')
        self.assertFalse((self.root / 'missing.sqlite').exists())
        self.writer.execute('PRAGMA user_version=99')
        with self.assertRaises(RuntimeError):
            release.inspect_and_backup(self.database)
