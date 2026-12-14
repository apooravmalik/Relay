import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from relay_lib.session_scope_exec import persist_join_receipt


class JoinReceiptTests(unittest.TestCase):
    def test_receipt_records_process_identity_and_fsyncs_file_and_parent(self):
        with tempfile.TemporaryDirectory() as directory:
            receipt = Path(directory) / 'joined.json'
            original = os.fsync
            with patch('relay_lib.session_scope_exec.os.fsync', wraps=original) as sync:
                persist_join_receipt(str(receipt), '/sys/fs/cgroup/relay-task-fixture', '123')
            self.assertEqual(sync.call_count, 2)
            value = json.loads(receipt.read_text())
            self.assertEqual(value['pid'], os.getpid())
            self.assertTrue(value['startTicks'].isdigit())
            self.assertEqual(value['inode'], '123')
            self.assertEqual(value['bootId'], Path('/proc/sys/kernel/random/boot_id').read_text().strip())
            self.assertEqual(receipt.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                persist_join_receipt(str(receipt), '/other', '456')
            self.assertEqual(json.loads(receipt.read_text()), value)

    def test_durability_failure_is_propagated_before_caller_can_execute(self):
        with tempfile.TemporaryDirectory() as directory:
            with patch('relay_lib.session_scope_exec.os.fsync', side_effect=PermissionError('denied')):
                with self.assertRaises(PermissionError):
                    persist_join_receipt(str(Path(directory) / 'joined.json'), '/scope', '1')


if __name__ == '__main__':
    unittest.main()
