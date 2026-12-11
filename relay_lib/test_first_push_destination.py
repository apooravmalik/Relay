import hashlib
import os
import json
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from relay_lib import export_workspace


class FirstPushDestinationTests(unittest.TestCase):
    def test_discovery_validation_and_collisions(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            root_id = hashlib.sha256(os.fsencode(str(root))).hexdigest()[:16]
            env = {'RELAY_HANDOFF_MANAGED': '1', 'RELAY_PROJECT_ROOTS': str(root)}
            with patch.dict(os.environ, env, clear=True):
                self.assertEqual(export_workspace.first_push_destination({})['roots'][0]['id'], root_id)
                request = {'root_id': root_id, 'name': 'my-app'}
                self.assertEqual(export_workspace.first_push_destination(request)['status'], 'AVAILABLE_UNRESERVED')
                for name in ('../bad', '.hidden', 'a/b', ''):
                    with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, 'invalid_request'):
                        export_workspace.first_push_destination({'root_id': root_id, 'name': name})
                (root / 'my-app').symlink_to(root / 'missing')
                with self.assertRaisesRegex(RuntimeError, 'destination_exists'):
                    export_workspace.first_push_destination(request)
                with self.assertRaisesRegex(RuntimeError, 'project_root_unavailable'):
                    export_workspace.first_push_destination({'root_id': 'bad', 'name': 'other'})

    def test_installed_helper_protocol(self):
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp).resolve()
            helper = Path(__file__).resolve().parents[1] / 'deploy/relay-handoff'
            env = {key: value for key, value in os.environ.items() if not key.startswith('RELAY_')}
            env['RELAY_PROJECT_ROOTS'] = str(root)
            result = subprocess.run([str(helper), '-', 'first_push_destination'], input='{}',
                                    env=env, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
            self.assertEqual(json.loads(result.stdout)['roots'][0]['path'], str(root))

    def test_unmanaged_helper_refused(self):
        with patch.dict(os.environ, {}, clear=True), self.assertRaisesRegex(RuntimeError, 'helper_upgrade_required'):
            export_workspace.first_push_destination({})


if __name__ == '__main__':
    unittest.main()
