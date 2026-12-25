"""Apply the reviewed two-file upgrade on the existing SG_PROD or SG_TX host."""

import importlib.util
import os
import signal
import subprocess
import sys
from pathlib import Path


profiles = {
    'SG_PROD': (
        'aa09ac712bef1a2ee6722f8f2de2cc07d02e079e8c132449712a3018f00e08e8', '/usr/bin/python3.12',
        'dab7be749d4040a3f3a011e5cf432f398682f5f6229e12760b907529b5b87933',
        '1cc5aee47333056bdf5a362ae25c6d1deb30afc92cc87a294f52ea159f8f2882',
    ),
    'SG_TX': (
        '26d152612fde29de718a6dd72ae69247b58b888ff7071173d3c1aaa8a555b48e', '/usr/bin/python3.14',
        'fbde1b4c13afcd93b2cca42a97bdb9bc214a8b2e585fbc087c82e7a7c78e1bb3',
        '79cebf106e1b071cd6d2399e7145d8f92ffd6ef8d1ddf0bd2610de3b7e983cbc',
    ),
}


def main(args):
    if len(args) < 2 or args[0] not in profiles:
        raise ValueError('用法：upgrade-installed-261225.py SG_PROD|SG_TX check|apply|rollback [/root/备份目录]')
    if not hasattr(os, 'geteuid') or os.geteuid() != 0:
        raise PermissionError('请以 root 执行')
    profile, *operation = args
    if operation not in (['check'], ['apply']) and not (len(operation) == 2 and operation[0] == 'rollback'):
        raise ValueError('仅支持 check、apply 或 rollback /root/备份目录')
    source = Path(os.path.abspath(__file__))
    engine = source.with_name('upgrade-sg-test-261224.py')
    for item in [*reversed(source.parents), source, engine]:
        meta = item.lstat()
        if item.is_symlink() or meta.st_uid != 0 or meta.st_gid != 0 or meta.st_mode & 0o022:
            raise PermissionError(f'必须从 root 受保护目录执行：{item}')
    if not engine.is_file() or engine.stat().st_nlink != 1:
        raise PermissionError('专项升级引擎不是独立的普通文件')
    spec = importlib.util.spec_from_file_location('helper_upgrade', engine)
    upgrade = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(upgrade)
    # Two deployed installations share a machine-id. Use each host's trusted SSH public key file.
    key, python, old, new = profiles[profile]
    upgrade.PROFILE = profile
    upgrade.MACHINE_ID = Path('/etc/ssh/ssh_host_ed25519_key.pub')
    upgrade.MACHINE_SHA = key
    upgrade.PYTHON = python
    upgrade.BACKUP_PREFIX = 'codexch-q261225-' + profile.lower() + '-'
    provision, services = upgrade.FILES
    upgrade.FILES = (provision._replace(before=(old,), after=new), services)
    signal.signal(signal.SIGHUP, upgrade.interrupted)
    signal.signal(signal.SIGTERM, upgrade.interrupted)
    upgrade.main(operation)


if __name__ == '__main__':
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        sys.exit(f'辅助程序专项升级未完成：{error}')
