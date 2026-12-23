import contextlib
import importlib.util
import io
import json
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch


source = Path(sys.argv.pop(1)).resolve()
spec = importlib.util.spec_from_file_location('customer_shell_provision', source)
provision = importlib.util.module_from_spec(spec)
if sys.platform == 'win32':
    # Policy fixtures substitute account and systemd calls. No Linux socket is opened on Windows.
    platform_modules = {name: ModuleType(name) for name in ('fcntl', 'grp', 'pwd')}
    with patch.dict(sys.modules, platform_modules):
        spec.loader.exec_module(provision)
else:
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
                if path.as_posix() == managed.pw_dir:
                    return SimpleNamespace(st_mode=stat.S_IFDIR | 0o700, st_uid=1002,
                                           st_gid=1002, st_dev=30, st_ino=40)
                return native_lstat(path)

            with contextlib.ExitStack() as stack:
                stack.enter_context(patch.object(provision, 'WORKERS', workers))
                stack.enter_context(patch.object(provision, 'REGISTRY', registry))
                stack.enter_context(patch.object(provision, 'trusted'))
                stack.enter_context(patch.object(provision.pwd, 'getpwuid', entries.__getitem__, create=True))
                stack.enter_context(patch.object(provision.pwd, 'getpwnam', return_value=account(1008, 'codex-web-deploy', ''), create=True))
                stack.enter_context(patch.object(provision.os, 'getgrouplist', return_value=[managed.pw_gid], create=True))
                stack.enter_context(patch.object(provision.grp, 'getgrgid', return_value=SimpleNamespace(gr_name=managed.pw_name), create=True))
                stack.enter_context(patch.object(Path, 'lstat', lstat))
                notifier = stack.enter_context(patch.object(provision, 'systemctl'))
                with self.assertRaises(PermissionError):
                    provision.grant(legacy.pw_uid)
                provision.grant(legacy.pw_uid, skip_legacy_workers=True)
                notifier.assert_not_called()
                with self.assertRaises(PermissionError):
                    provision.grant(malformed.pw_uid, skip_legacy_workers=True)
                errors = io.StringIO()
                with contextlib.redirect_stderr(errors), self.assertRaises(RuntimeError):
                    provision.sync()
                self.assertIn('Worker UID 1001', errors.getvalue())
                self.assertNotIn('Worker UID 1000', errors.getvalue())
                self.assertEqual([item.name for item in registry.iterdir()], ['codex-user-current.json'], errors.getvalue())
                notifier.assert_called_once_with('enable', '--now', 'codexch-customer-shelld@codex-user-current.socket')

    def test_fresh_verify_and_preparation_cleanup(self):
        with tempfile.TemporaryDirectory() as staging, contextlib.ExitStack() as stack:
            root = Path(staging)
            for name, location in {'REGISTRY': 'etc/registry', 'WORKERS': 'etc/app/workers', 'RUNTIME': 'run/shell',
                                   'LIB': 'usr/lib/shell', 'BIN': 'usr/bin/shell', 'UNITS': 'etc/units',
                                   'TMPFILES': 'etc/tmpfiles/shell.conf'}.items():
                stack.enter_context(patch.object(provision, name, root / location))
            files = provision.installed_files()
            for path in files:
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_text(provision.INSTALL_MARKER + '\n', encoding='utf-8')
            provision.REGISTRY.mkdir()
            provision.RUNTIME.mkdir(parents=True)
            lock = provision.REGISTRY / '.lock'
            lock.touch()
            stack.enter_context(patch.object(provision, 'trusted', side_effect=lambda path, directory=False:
                SimpleNamespace(st_mode=files.get(path, 0o600)) if path.exists() else path.stat()))
            systemctl = stack.enter_context(patch.object(provision, 'systemctl'))

            provision.verify()
            provision.TMPFILES.unlink()
            with self.assertRaises(FileNotFoundError):
                provision.verify()
            # Cleanup supports an interrupted fresh install, but refuses unknown data.
            unknown = provision.REGISTRY / 'customer.json'
            unknown.touch()
            with self.assertRaisesRegex(PermissionError, '未知文件'):
                provision.cleanup(True)
            self.assertTrue(provision.BIN.exists())
            unknown.unlink()
            provision.cleanup(False)
            self.assertTrue(provision.BIN.exists())
            provision.cleanup(True)
            self.assertFalse(provision.BIN.exists())
            self.assertFalse(provision.REGISTRY.exists())
            self.assertFalse(provision.RUNTIME.exists())
            systemctl.assert_called_with('daemon-reload')

    def test_registered_customer_needs_an_active_enabled_socket(self):
        with tempfile.TemporaryDirectory() as staging, contextlib.ExitStack() as stack:
            root = Path(staging)
            for name, location in {'REGISTRY': 'registry', 'WORKERS': 'workers', 'RUNTIME': 'runtime', 'LIB': 'lib'}.items():
                stack.enter_context(patch.object(provision, name, root / location))
                (root / location).mkdir()
            identity = {'uid': 1002, 'gid': 1002, 'deployment': 1008, 'device': 30, 'inode': 40}
            username = 'codex-user-current'
            (provision.WORKERS / '1002.json').touch()
            (provision.REGISTRY / (username + '.json')).write_text(json.dumps(identity))
            stack.enter_context(patch.object(provision, 'trusted'))
            stack.enter_context(patch.object(provision, 'installed_files', return_value={}))
            stack.enter_context(patch.object(provision, 'worker_identity', return_value=(username, identity)))
            with self.assertRaises(FileNotFoundError):
                provision.verify()
            socket = SimpleNamespace(st_mode=stat.S_IFSOCK | 0o600, st_uid=1008)
            systemctl = stack.enter_context(patch.object(provision, 'systemctl', return_value='enabled\n'))
            with patch.object(Path, 'lstat', return_value=socket):
                provision.verify()
                self.assertEqual([call.args for call in systemctl.call_args_list], [
                    ('is-enabled', 'codexch-customer-shelld@codex-user-current.socket'),
                    ('is-active', '--quiet', 'codexch-customer-shelld@codex-user-current.socket')])
                systemctl.return_value = 'enabled-runtime\n'
                with self.assertRaisesRegex(PermissionError, '重启后启用'):
                    provision.verify()


if __name__ == '__main__':
    unittest.main()
