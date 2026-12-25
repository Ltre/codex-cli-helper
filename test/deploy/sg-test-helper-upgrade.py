import contextlib
import importlib.util
import io
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path
from types import ModuleType, SimpleNamespace
from unittest.mock import patch


source = Path(__file__).resolve().parents[2] / 'tool/create-deploy-user'
spec = importlib.util.spec_from_file_location('sg_test_upgrade', source / 'upgrade-sg-test-261224.py')
upgrade = importlib.util.module_from_spec(spec)
with patch.dict(sys.modules, {'fcntl': ModuleType('fcntl')} if sys.platform == 'win32' else {}):
    spec.loader.exec_module(upgrade)


class SourceChecks(unittest.TestCase):
    def test_sources_match_the_two_reviewed_installation_digests(self):
        with patch.object(upgrade, 'read_trusted', side_effect=Path.read_bytes), patch.object(upgrade.subprocess, 'run') as run:
            proposed = upgrade.candidate(source)
        self.assertEqual([upgrade.sha(data) for data in proposed.values()], [file.after for file in upgrade.FILES])
        run.assert_called_once_with(['/bin/bash', '-p', '-n'], input=proposed[upgrade.FILES[1]], check=True, timeout=15)

    def test_production_profiles_render_the_reviewed_provision_on_each_python_version(self):
        adapter_spec = importlib.util.spec_from_file_location('installed_upgrade', source / 'upgrade-installed-261225.py')
        adapter = importlib.util.module_from_spec(adapter_spec)
        adapter_spec.loader.exec_module(adapter)
        self.assertEqual(set(adapter.profiles), {'SG_PROD', 'SG_TX'})
        self.assertEqual(len({values[0] for values in adapter.profiles.values()}), 2)
        provision, services = upgrade.FILES
        for profile, (_, python, old, new) in adapter.profiles.items():
            with self.subTest(profile=profile), patch.object(upgrade, 'PYTHON', python), \
                    patch.object(upgrade, 'FILES', (provision._replace(before=(old,), after=new), services)), \
                    patch.object(upgrade, 'read_trusted', side_effect=Path.read_bytes), patch.object(upgrade.subprocess, 'run'):
                candidate = upgrade.candidate(source)
                self.assertEqual([upgrade.sha(data) for data in candidate.values()], [file.after for file in upgrade.FILES])

    def test_trust_rejects_wrong_owner_write_permissions_and_links(self):
        file = Path('test-file')
        for mode, uid, gid, links in ((stat.S_IFREG | 0o775, 0, 0, 1), (stat.S_IFREG | 0o700, 1001, 0, 1),
                                       (stat.S_IFREG | 0o700, 0, 1001, 1), (stat.S_IFREG | 0o700, 0, 0, 2),
                                       (stat.S_IFLNK | 0o700, 0, 0, 1), (stat.S_IFREG | 0o755, 0, 0, 1)):
            info = SimpleNamespace(st_mode=mode, st_uid=uid, st_gid=gid, st_nlink=links)
            with patch.object(Path, 'lstat', return_value=info), self.assertRaises(PermissionError):
                upgrade.trusted(file, mode=0o700)

    def test_wrong_host_is_rejected_and_verify_runs_as_deploy(self):
        with patch.object(upgrade, 'read_trusted', return_value=b'not SG_TEST'), self.assertRaises(PermissionError):
            upgrade.check_host()
        with patch.object(upgrade.subprocess, 'run') as run:
            upgrade.verify(b'fixture contents')
            self.assertEqual(run.call_args.args[0], ['/usr/sbin/runuser', '-u', upgrade.DEPLOY, '--',
                                                   str(upgrade.PYTHON), '-I', '-B', '-', 'verify'])
            self.assertEqual(run.call_args.kwargs['input'], b'fixture contents')
            upgrade.verify()
            self.assertEqual(run.call_args.args[0], ['/usr/sbin/runuser', '-u', upgrade.DEPLOY, '--',
                                                   str(upgrade.FILES[0].target), 'verify'])


class PatchRoundTrip(unittest.TestCase):
    def setUp(self):
        self.stack = contextlib.ExitStack()
        self.addCleanup(self.stack.close)
        self.root = Path(self.stack.enter_context(tempfile.TemporaryDirectory())) / 'root'
        self.root.mkdir()
        self.helper = self.root.parent / 'installed'
        self.helper.mkdir()
        self.stack.enter_context(contextlib.redirect_stdout(io.StringIO()))
        self.stack.enter_context(contextlib.redirect_stderr(io.StringIO()))
        self.stack.enter_context(patch.object(upgrade, 'ROOT', self.root))
        self.stack.enter_context(patch.object(upgrade, 'trusted_tree'))
        self.stack.enter_context(patch.object(upgrade, 'trusted'))
        self.stack.enter_context(patch.object(upgrade, 'sync_directory'))
        for operation in ('fchown', 'fchmod'):
            self.stack.enter_context(patch.object(upgrade.os, operation, create=True))
        self.before = {}
        self.after = {}
        for index, name in enumerate(('provision', 'manage-services')):
            path = self.helper / name
            marker = upgrade.FILES[index].marker
            before = marker + b'\nold verified\n'
            after = marker + b'\nnew verified\n'
            file = upgrade.File(path, upgrade.FILES[index].mode, name, marker, (upgrade.sha(before),), upgrade.sha(after))
            path.write_bytes(before)
            self.before[file] = before
            self.after[file] = after
        self.stack.enter_context(patch.object(upgrade, 'FILES', tuple(self.before)))
        self.other = self.helper / 'other-config'
        self.other.write_bytes(b'existing unrelated file')

    def test_backup_apply_and_manual_rollback_restore_exact_bytes(self):
        upgrade.backup(self.before)
        [saved] = self.root.iterdir()
        upgrade.activate(self.before, self.after, lambda: self.assertEqual(upgrade.installed(), self.after))
        self.assertEqual({path.name for path in saved.iterdir()}, {'provision', 'manage-services'})
        for file, data in self.before.items():
            self.assertEqual((saved / file.target.name).read_bytes(), data)
        upgrade.rollback(saved, upgrade.installed())
        self.assertEqual(upgrade.installed(), self.before)
        self.assertEqual(self.other.read_bytes(), b'existing unrelated file')
        self.assertEqual(len(list(self.helper.iterdir())), 3)

    def test_validation_failure_restores_both_targets(self):
        def reject():
            self.assertEqual(upgrade.installed(), self.after)
            raise RuntimeError('Deploy verify failed')

        with self.assertRaisesRegex(RuntimeError, 'Deploy verify failed'):
            upgrade.activate(self.before, self.after, reject)
        self.assertEqual(upgrade.installed(), self.before)
        self.assertEqual(len(list(self.helper.iterdir())), 3)

    def test_second_replace_failure_restores_first_target(self):
        orig_replace = os.replace
        second = upgrade.FILES[1]

        def refuse_second(src, dest):
            if dest == second.target:
                raise OSError('rename failed')
            orig_replace(src, dest)

        with patch.object(upgrade.os, 'replace', side_effect=refuse_second), self.assertRaisesRegex(OSError, 'rename failed'):
            upgrade.activate(self.before, self.after, self.fail)
        self.assertEqual(upgrade.installed(), self.before)

    def test_unrecognized_current_file_stops_before_replacement(self):
        helper = upgrade.FILES[1].target
        helper.write_bytes(upgrade.FILES[1].marker + b'\nunknown content')
        with self.assertRaisesRegex(RuntimeError, r'manage-services.*SHA-256'):
            upgrade.installed()
        self.assertEqual(upgrade.FILES[0].target.read_bytes(), self.before[upgrade.FILES[0]])
        self.assertEqual(list(self.root.iterdir()), [])


if __name__ == '__main__':
    unittest.main()
