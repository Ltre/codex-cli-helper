import contextlib
import importlib.util
import io
import json
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch


source = Path(sys.argv.pop(1)).resolve()
spec = importlib.util.spec_from_file_location('customer_shell_provision', source)
provision = importlib.util.module_from_spec(spec)
spec.loader.exec_module(provision)


def account(uid, name, marker='Codex Web customer'):
    return SimpleNamespace(pw_name=name, pw_uid=uid, pw_gid=uid, pw_gecos=marker,
                           pw_dir='/home/' + name, pw_shell='/bin/bash')


class ProvisionSync(unittest.TestCase):
    def test_mixed_registry_keeps_ordinary_workers_out_of_the_shell(self):
        legacy = account(1000, 'legacy-worker', '')
        malformed = account(1001, 'codex-user-old', '')
        managed = account(1002, 'codex-user-current')
        entries = {row.pw_uid: row for row in (legacy, malformed, managed)}
        with tempfile.TemporaryDirectory() as staging:
            work = Path(staging)
            workers = work / 'workers'
            registry = work / 'registry'
            workers.mkdir()
            registry.mkdir()
            for uid, record in entries.items():
                (workers / f'{uid}.json').write_text(json.dumps({
                    'uid': uid, 'managedBy': provision.MARKER, 'homeDir': record.pw_dir,
                }))
            native_lstat = Path.lstat

            def lstat(path):
                if str(path) == managed.pw_dir:
                    return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1002,
                                           st_gid=1002, st_dev=30, st_ino=40)
                return native_lstat(path)

            with contextlib.ExitStack() as stack:
                stack.enter_context(patch.object(provision, 'WORKERS', workers))
                stack.enter_context(patch.object(provision, 'REGISTRY', registry))
                stack.enter_context(patch.object(provision, 'trusted'))
                stack.enter_context(patch.object(provision.pwd, 'getpwuid', entries.__getitem__))
                stack.enter_context(patch.object(provision.pwd, 'getpwnam', return_value=account(1008, 'codex-web-deploy', '')))
                stack.enter_context(patch.object(provision.os, 'getgrouplist', return_value=[managed.pw_gid]))
                stack.enter_context(patch.object(provision.grp, 'getgrgid', return_value=SimpleNamespace(gr_name=managed.pw_name)))
                stack.enter_context(patch.object(Path, 'lstat', lstat))
                notifier = stack.enter_context(patch.object(provision, 'systemctl'))
                with self.assertRaises(PermissionError):
                    provision.grant(legacy.pw_uid)
                errors = io.StringIO()
                with contextlib.redirect_stderr(errors), self.assertRaises(RuntimeError):
                    provision.sync()
                self.assertIn('Worker UID 1001', errors.getvalue())
                self.assertNotIn('Worker UID 1000', errors.getvalue())
                self.assertEqual([item.name for item in registry.iterdir()], ['codex-user-current.json'])
                notifier.assert_called_once_with('enable', '--now', 'codexch-customer-shelld@codex-user-current.socket')


if __name__ == '__main__':
    unittest.main()
