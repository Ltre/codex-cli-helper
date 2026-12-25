"""Update the two installed SG_TEST helpers after checking their exact baselines."""

import fcntl
import hashlib
import os
import signal
import stat
import subprocess
import sys
import tempfile
from contextlib import ExitStack, contextmanager
from pathlib import Path
from typing import NamedTuple


DEPLOY = 'codex-web-deploy'
PROFILE = 'SG_TEST'
PYTHON = '/usr/bin/python3.12'
MACHINE_ID = Path('/etc/machine-id')
MACHINE_SHA = '93a85bc74c7ae49580c6d99511a242c430bdb7b5ab378d77a9e880b903bd6f05'
ROOT = Path('/root')
BACKUP_PREFIX = 'codexch-q261224-1-'
LOCKS = (Path('/opt/codex-web-provision/.services.lock'), Path('/etc/codexch-customer-shelld/.lock'))


class File(NamedTuple):
    target: Path
    mode: int
    source: str
    marker: bytes
    before: tuple[str, ...]
    after: str


FILES = (
    File(Path('/usr/local/lib/codexch-customer-shell/provision'), 0o755, 'customer-shell/provision.py',
         b'# Managed by codex-cli-helper: customer-shell-v1',
         ('fe3758e7be98d352304a25d8ca322f2368a6154ec983cbeb59bdb61f3c0b4b4d',),  # Installed 8e35d0c
         '1cc5aee47333056bdf5a362ae25c6d1deb30afc92cc87a294f52ea159f8f2882'),
    File(Path('/opt/codex-web-provision/manage-services'), 0o700, 'manage-services.sh',
         b'# Managed by codex-cli-helper: project-services-v1',
         ('199119645b16bab6b9db563c813781eb64e1c198d418b8f6be89c2b9efaf4507',   # e452096
          '63cb1fdbc6b3e4cc421c4d5bcb50b672430e053444d48d7a793013277d38bb50'),  # 8e35d0c
         '103939697add771cbd8c667a3969c380397e0635c32f5917a460c378776d04c4'),
)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def trusted(path, *, directory=False, mode=None):
    meta = path.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if (not kind(meta.st_mode) or (meta.st_uid, meta.st_gid) != (0, 0)
            or meta.st_mode & 0o022 or (not directory and meta.st_nlink != 1)
            or (mode is not None and stat.S_IMODE(meta.st_mode) != mode)):
        raise PermissionError(f'不是预期的 root 文件或目录：{path}')
    return meta


def trusted_tree(path):
    for directory in reversed((path, *path.parents)):
        trusted(directory, directory=True)


def read_trusted(path, mode=None):
    trusted_tree(path.parent)
    trusted(path, mode=mode)
    return path.read_bytes()


def check_host():
    if sha(read_trusted(MACHINE_ID)) != MACHINE_SHA:
        raise PermissionError(f'机器指纹与 {PROFILE} 不符，未改动文件')
    if Path('/usr/bin/python3').resolve(strict=True) != Path(PYTHON):
        raise RuntimeError(f'系统 Python 与已核验的 {PROFILE} 安装不符')


def check_version(file, data, allowed, path):
    digest = sha(data)
    if digest not in allowed or file.marker not in data.splitlines()[:2]:
        raise RuntimeError(f'版本不匹配：{path}（SHA-256 {digest}），未覆盖该文件')


def installed():
    current = {}
    for file in FILES:
        data = read_trusted(file.target, file.mode)
        check_version(file, data, (*file.before, file.after), file.target)
        current[file] = data
        print(f'已安装 {file.target} SHA-256 {sha(data)}')
    return current


def candidate(directory):
    result = {}
    for file in FILES:
        path = directory / file.source
        data = read_trusted(path).replace(b'\r\n', b'\n')
        if file == FILES[0]:
            data = f'#!{PYTHON} -I\n'.encode() + file.marker + b'\n' + data
        check_version(file, data, (file.after,), path)
        result[file] = data
        print(f'待安装 {file.target} SHA-256 {sha(data)}')
    compile(result[FILES[0]], FILES[0].source, 'exec')
    subprocess.run(['/bin/bash', '-p', '-n'], input=result[FILES[1]], check=True, timeout=15)
    return result


def verify(data=None):
    if data is None:
        command = [str(FILES[0].target), 'verify']
    else:
        command = [PYTHON, '-I', '-B', '-', 'verify']
    subprocess.run(['/usr/sbin/runuser', '-u', DEPLOY, '--', *command], input=data,
                   check=True, timeout=120)


@contextmanager
def locked():
    with ExitStack() as stack:
        for path in LOCKS:
            trusted_tree(path.parent)
            if trusted(path, mode=0o600).st_size:
                raise RuntimeError(f'锁文件状态不符：{path}')
            descriptor = os.open(path, os.O_RDWR | os.O_NOFOLLOW)
            stack.callback(os.close, descriptor)
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def write_file(stream, data, mode):
    os.fchown(stream.fileno(), 0, 0)
    os.fchmod(stream.fileno(), mode)
    stream.write(data)
    stream.flush()
    os.fsync(stream.fileno())


@contextmanager
def staged(file, data):
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=file.target.parent, prefix='.q261224-1-', delete=False) as stream:
            temporary = Path(stream.name)
            write_file(stream, data, file.mode)
        yield temporary
    finally:
        if temporary is not None:
            temporary.unlink(missing_ok=True)


def activate(current, requested, postcheck):
    changed = [file for file in requested if current[file] != requested[file]]
    with ExitStack() as stack:
        incoming = {file: stack.enter_context(staged(file, requested[file])) for file in changed}
        previous = {file: stack.enter_context(staged(file, current[file])) for file in changed}
        touched = []
        try:
            for file in changed:
                touched.append(file)
                os.replace(incoming[file], file.target)
                sync_directory(file.target.parent)
            postcheck()
        except (Exception, KeyboardInterrupt):
            failed = []
            for file in reversed(touched):
                try:
                    if file.target.read_bytes() != current[file]:
                        os.replace(previous[file], file.target)
                        sync_directory(file.target.parent)
                except OSError:
                    failed.append(str(file.target))
            if failed:
                raise RuntimeError('自动回退未完成，请使用预先输出的备份目录：' + ', '.join(failed)) from None
            if touched:
                print('已回退至本次执行前版本。', file=sys.stderr)
            raise


def backup(current):
    trusted_tree(ROOT)
    directory = Path(tempfile.mkdtemp(prefix=BACKUP_PREFIX, dir=ROOT))
    for file, data in current.items():
        path = directory / file.target.name
        with path.open('xb') as stream:
            write_file(stream, data, 0o600)
        if read_trusted(path, 0o600) != data:
            raise RuntimeError(f'备份读回不一致：{path}')
    sync_directory(directory)
    sync_directory(ROOT)
    print(f'备份目录 {directory}', flush=True)


def rollback(directory, current):
    if directory.parent != ROOT or not directory.name.startswith(BACKUP_PREFIX):
        raise RuntimeError('请传入 apply 输出的 /root 专项备份目录')
    trusted(directory, directory=True, mode=0o700)
    previous = {}
    for file in reversed(FILES):
        path = directory / file.target.name
        previous[file] = read_trusted(path, 0o600)
        check_version(file, previous[file], (*file.before, file.after), path)
        if sha(current[file]) != file.after and current[file] != previous[file]:
            raise RuntimeError(f'{file.target} 已换成其他旧版，请核对后再回退')

    def check_restored():
        for file, data in previous.items():
            if read_trusted(file.target, file.mode) != data:
                raise RuntimeError(f'回退后内容校验失败：{file.target}')

    activate(current, previous, check_restored)
    print('已按备份校验并恢复两个辅助程序。')


def interrupted(number, _frame):
    raise InterruptedError(f'收到信号 {number}')


def main(args):
    if args not in (['check'], ['apply']) and not (len(args) == 2 and args[0] == 'rollback'):
        raise ValueError('用法：upgrade-sg-test-261224.py check | apply | rollback /root/备份目录')
    if not hasattr(os, 'geteuid') or os.geteuid() != 0:
        raise PermissionError(f'请在 {PROFILE} 以 root 执行')
    os.umask(0o077)
    source = Path(os.path.abspath(__file__))
    trusted_tree(source.parent)
    trusted(source)
    check_host()
    if args[0] == 'check':
        installed()
        verify(candidate(source.parent)[FILES[0]])
        print(f'{PROFILE} 预检通过。')
        return
    with locked():
        current = installed()
        if args[0] == 'rollback':
            rollback(Path(args[1]), current)
            return
        desired = candidate(source.parent)
        verify(desired[FILES[0]])
        if current != desired:
            backup(current)

        def postcheck():
            if installed() != desired:
                raise RuntimeError('安装后两个文件的内容与候选不一致')
            verify()

        activate(current, desired, postcheck)
        print('两个辅助程序已经验证，Deploy verify 退出码 0。')


if __name__ == '__main__':
    signal.signal(signal.SIGHUP, interrupted)
    signal.signal(signal.SIGTERM, interrupted)
    try:
        main(sys.argv[1:])
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError, KeyboardInterrupt) as error:
        sys.exit(f'SG_TEST 专项更新未完成：{error}')
