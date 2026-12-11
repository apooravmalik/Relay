import errno
import os
from pathlib import Path
import tempfile
import sys
import unittest
from unittest.mock import patch

from relay_lib.publication import publish_noreplace


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.source = self.root / 'staged'
        self.source.mkdir()
        (self.source / 'file').write_text('staged')
        self.destination = self.root / 'destination'

    def test_publishes_directory(self):
        publish_noreplace(self.source, self.destination)
        self.assertFalse(self.source.exists())
        self.assertEqual((self.destination / 'file').read_text(), 'staged')

    def test_existing_directory_or_symlink_is_never_replaced(self):
        for kind in ('directory', 'symlink'):
            with self.subTest(kind=kind):
                if kind == 'directory':
                    self.destination.mkdir()
                else:
                    self.destination.symlink_to(self.root / 'missing')
                with self.assertRaises(OSError) as caught:
                    publish_noreplace(self.source, self.destination)
                self.assertEqual(caught.exception.errno, errno.EEXIST)
                self.assertEqual((self.source / 'file').read_text(), 'staged')
                if kind == 'directory': self.destination.rmdir()
                else: self.destination.unlink()

    def test_unsupported_platform_fails_closed(self):
        with patch('relay_lib.publication.sys.platform', 'unsupported'):
            with self.assertRaises(OSError) as caught:
                publish_noreplace(self.source, self.destination)
        self.assertEqual(caught.exception.errno, errno.ENOTSUP)
        self.assertTrue(self.source.is_dir())
        self.assertFalse(self.destination.exists())

    @unittest.skipUnless(sys.platform.startswith('linux'), 'Linux directory-relative rename')
    def test_pinned_directory_is_not_redirected_by_a_parent_symlink(self):
        parent = self.root / 'parent'
        parent.mkdir()
        (parent / 'staged').mkdir()
        (parent / 'staged/file').write_text('verified')
        outside = self.root / 'outside'
        outside.mkdir()
        fd = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            moved = self.root / 'moved'
            parent.rename(moved)
            parent.symlink_to(outside)
            publish_noreplace('staged', 'destination', source_dir_fd=fd, destination_dir_fd=fd)
            self.assertEqual((moved / 'destination/file').read_text(), 'verified')
            self.assertFalse((outside / 'destination').exists())
        finally:
            os.close(fd)


if __name__ == '__main__':
    unittest.main()
