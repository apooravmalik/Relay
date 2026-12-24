import hashlib
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from relay_lib import export_workspace
from relay_lib.export_workspace import hash_staged_blob

# scripts/check-cli-package.sh runs this file against the packed tarball:
# RELAY_EXPECT_HELPER_ROOT is the installed package and RELAY_PACKED_HELPER its
# deploy/relay-handoff. In the checkout both default to the checkout's copies.
CHECKOUT = Path(__file__).resolve().parents[1]
HELPER = Path(os.environ.get('RELAY_PACKED_HELPER') or CHECKOUT / 'deploy' / 'relay-handoff')


def git_blob_oid(data):
    return hashlib.sha1(b'blob ' + str(len(data)).encode() + b'\0' + data).hexdigest()


class HashStagedBlobRegressionTests(unittest.TestCase):
    """Regression test for issue #39: a staged blob read through a buffered reader
    that was rewound with seek(0) was hashed from EOF, causing a short read in git."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(); self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name) / 'repo'
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        self.blob = Path(self.tmp.name) / 'blob'
        # Longer than the 43-byte LFS signature probe so the old buffered path was exercised.
        self.data = b'new staged content, not present in the destination\n' * 20
        self.blob.write_bytes(self.data)

    def _open_unbuffered(self):
        return os.fdopen(os.open(self.blob, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb', buffering=0)

    def test_module_under_test_is_the_expected_build(self):
        expected = Path(os.environ.get('RELAY_EXPECT_HELPER_ROOT') or CHECKOUT).resolve()
        self.assertEqual(Path(export_workspace.__file__).resolve().parents[1], expected)

    def test_hashes_full_blob_after_probing_the_head(self):
        with self._open_unbuffered() as stream:
            self.assertTrue(stream.read(43))  # same probe prepare_git_index performs
            oid = hash_staged_blob(self.root, stream)
        self.assertEqual(oid, git_blob_oid(self.data))
        stored = subprocess.run(['git', '-C', str(self.root), 'cat-file', 'blob', oid],
                                check=True, capture_output=True).stdout
        self.assertEqual(stored, self.data)

    def test_hashes_blob_when_not_probed(self):
        with self._open_unbuffered() as stream:
            oid = hash_staged_blob(self.root, stream)
        self.assertEqual(oid, git_blob_oid(self.data))

    def test_installed_entry_point_passes_the_regression(self):
        # The same check the helper upgrade runs before switching to a release.
        done = subprocess.run([str(HELPER), '_', 'selftest'], capture_output=True, text=True,
                              env={**os.environ, 'HOME': self.tmp.name})
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        result = json.loads(done.stdout)
        self.assertEqual((result['status'], result['checks']['hash_staged_blob']), ('ok', 'ok'))

    def test_selftest_rejects_the_buffered_regression(self):
        # Reintroduce the #39 bug (no descriptor rewind) and prove selftest catches it.
        original = export_workspace.hash_staged_blob

        def buffered(root, stream):
            return export_workspace.run_git(root, 'hash-object', '-w', '--stdin', stdin=stream).stdout.decode().strip()

        export_workspace.hash_staged_blob = buffered
        try:
            with self.assertRaises(RuntimeError) as caught:
                export_workspace.selftest()
        finally:
            export_workspace.hash_staged_blob = original
        self.assertIn('selftest_failed', str(caught.exception))


if __name__ == '__main__':
    unittest.main()
