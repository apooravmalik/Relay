import hashlib
import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from relay_lib.export_workspace import hash_staged_blob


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


if __name__ == '__main__':
    unittest.main()
