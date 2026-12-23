import fcntl
import grp
import json
import os
import pwd
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path


REGISTRY = Path('/etc/codexch-customer-shelld')
WORKERS = Path('/etc/codex-web-monitor/workers')
RUNTIME = Path('/run/codexch-customer-shelld')
LIB = Path('/usr/local/lib/codexch-customer-shell')
BIN = Path('/usr/local/bin/codexch-customer-shell')
UNITS = Path('/etc/systemd/system')
TMPFILES = Path('/etc/tmpfiles.d/codexch-customer-shelld.conf')
SYSTEMCTL = '/usr/bin/systemctl'
CUSTOMER = re.compile(r'codex-user-[a-z][a-z0-9-]{0,20}')
MARKER = 'codex-cli-helper: project-services-v1'
INSTALL_MARKER = '# Managed by codex-cli-helper: customer-shell-v1'


def trusted(file, directory=False):
    meta = file.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(meta.st_mode) or meta.st_uid != 0 or meta.st_gid != 0 or meta.st_mode & 0o022:
        raise PermissionError('root 管理路径不可信：' + str(file))
    return meta


def systemctl(*args, capture=False):
    return subprocess.run([SYSTEMCTL, *args], check=True, timeout=45, capture_output=capture, text=capture).stdout


def units(name):
    return ('codexch-customer-shelld@' + name + '.socket', 'codexch-customer-shelld@' + name + '.service')


def worker_identity(uid, *, skip_legacy_workers=False):
    if not 1000 <= uid < 65534:
        raise ValueError('拒绝系统 UID')
    trusted(WORKERS, True)
    source = WORKERS / (str(uid) + '.json')
    trusted(source)
    worker = json.loads(source.read_text())
    target = pwd.getpwuid(uid)
    if worker.get('uid') != uid or worker.get('managedBy') != MARKER or target.pw_dir != worker.get('homeDir'):
        raise PermissionError('Worker 登记与客户身份不符')
    if skip_legacy_workers and not target.pw_name.startswith('codex-user-') and target.pw_gecos != 'Codex Web customer':
        return
    deploy = pwd.getpwnam('codex-web-deploy')
    if not (CUSTOMER.fullmatch(target.pw_name) and target.pw_gecos == 'Codex Web customer'
            and target.pw_dir == '/home/' + target.pw_name and target.pw_shell == '/bin/bash'
            and uid != deploy.pw_uid and 1000 <= target.pw_gid < 65534
            and grp.getgrgid(target.pw_gid).gr_name == target.pw_name
            and set(os.getgrouplist(target.pw_name, target.pw_gid)) == {target.pw_gid}):
        raise PermissionError('目标不是已登记的受管客户')
    home = Path(target.pw_dir).lstat()
    if not stat.S_ISDIR(home.st_mode) or (home.st_uid, home.st_gid, stat.S_IMODE(home.st_mode)) != (uid, target.pw_gid, 0o700):
        raise PermissionError('客户 HOME 身份不符合约束')
    return target.pw_name, {'uid': uid, 'gid': target.pw_gid, 'deployment': deploy.pw_uid,
                            'device': home.st_dev, 'inode': home.st_ino}


def grant(uid, *, skip_legacy_workers=False):
    worker = worker_identity(uid, skip_legacy_workers=skip_legacy_workers)
    if worker is None:
        return
    name, identity = worker
    destination = REGISTRY / (name + '.json')
    if os.path.lexists(destination):
        trusted(destination)
        if json.loads(destination.read_text()) != identity:
            raise PermissionError('现有授权身份已变化，需要管理员核对')
    else:
        fd, temporary = tempfile.mkstemp(dir=REGISTRY, prefix='.grant-')
        try:
            with os.fdopen(fd, 'w') as stream:
                json.dump(identity, stream)
                stream.flush()
                os.fsync(stream.fileno())
                os.fchmod(stream.fileno(), 0o644)
            os.link(temporary, destination)
        finally:
            os.unlink(temporary)
    systemctl('enable', '--now', units(name)[0])


def revoke(uid, name):
    if not 1000 <= uid < 65534 or not CUSTOMER.fullmatch(name) or pwd.getpwnam(name).pw_uid != uid:
        raise ValueError('撤销目标身份不符')
    current = REGISTRY / (name + '.json')
    if not os.path.lexists(current):
        return
    trusted(current)
    if json.loads(current.read_text()).get('uid') != uid:
        raise PermissionError('授权记录不属于当前客户')
    socket, service = units(name)
    systemctl('stop', socket, service)
    systemctl('disable', socket)
    current.unlink()


def sync():
    trusted(WORKERS, True)
    failed = False
    for source in sorted(WORKERS.glob('[1-9]*.json')):
        try:
            grant(int(source.stem), skip_legacy_workers=True)
        except (OSError, ValueError, KeyError, subprocess.SubprocessError) as error:
            print('Worker UID ' + source.stem + ' 的运维授权未完成：' + str(error), file=sys.stderr)
            failed = True
    if failed:
        raise RuntimeError('部分客户运维授权未完成，请核对上述记录。')


def installed_files():
    return {BIN: 0o755, LIB / 'provision': 0o755, LIB / 'codexch-customer-shelld': 0o755, TMPFILES: 0o644,
            UNITS / 'codexch-customer-shelld@.socket': 0o644, UNITS / 'codexch-customer-shelld@.service': 0o644}


def check_installed(path, mode):
    # 只读核对 root 安装文件的固定标记与权限。
    if stat.S_IMODE(trusted(path).st_mode) != mode or INSTALL_MARKER not in path.read_text(encoding='utf-8').splitlines()[:2]:
        raise PermissionError('安装文件标记或权限不符：' + str(path))


def verify():
    for directory in (LIB, REGISTRY, RUNTIME):
        trusted(directory, True)
    for path, mode in installed_files().items():
        check_installed(path, mode)
    expected = set()
    if os.path.lexists(WORKERS):
        trusted(WORKERS, True)
        for source in sorted(WORKERS.glob('[1-9]*.json')):
            worker = worker_identity(int(source.stem), skip_legacy_workers=True)
            if worker is None:
                continue
            name, identity = worker
            record = REGISTRY / (name + '.json')
            expected.add(record)
            trusted(record)
            if json.loads(record.read_text()) != identity:
                raise PermissionError('独立运维授权与客户身份不符：' + name)
            socket = (RUNTIME / (name + '.sock')).lstat()
            if not stat.S_ISSOCK(socket.st_mode) or socket.st_uid != identity['deployment'] or stat.S_IMODE(socket.st_mode) != 0o600:
                raise PermissionError('独立运维 Socket 的身份或权限不符：' + name)
            unit = units(name)[0]
            if systemctl('is-enabled', unit, capture=True).strip() != 'enabled':
                raise PermissionError('独立运维 Socket 未设置为重启后启用：' + name)
            systemctl('is-active', '--quiet', unit)
    if set(REGISTRY.glob('*.json')) != expected:
        raise PermissionError('存在未对应到受管 Worker 的独立运维授权记录')
    print('PASS: 独立运维 Shell 安装及客户 Socket，共 %d 个受管客户' % len(expected))


def cleanup(apply):
    if os.path.lexists(WORKERS.parent):
        raise PermissionError('已有业务配置，请按应用卸载流程处理独立运维 Shell')
    files = installed_files()
    present = [path for path in files if os.path.lexists(path)]
    for path in present:
        for parent in path.parents:
            trusted(parent, True)
        check_installed(path, files[path])
    lock = REGISTRY / '.lock'
    directories = [directory for directory in (LIB, RUNTIME, REGISTRY) if os.path.lexists(directory)]
    for directory in directories:
        for parent in (directory, *directory.parents):
            trusted(parent, True)
        allowed = {path for path in present if path.parent == directory}
        if directory == REGISTRY and os.path.lexists(lock):
            if stat.S_IMODE(trusted(lock).st_mode) != 0o600:
                raise PermissionError('独立运维授权锁权限异常')
            allowed.add(lock)
        if set(directory.iterdir()) - allowed:
            raise PermissionError('存在独立运维实例、授权或未知文件，保留目录：' + str(directory))
    if (set(UNITS.glob('codexch-customer-shelld@*')) - set(files) or
            any((UNITS / 'sockets.target.wants').glob('codexch-customer-shelld@*.socket'))):
        raise PermissionError('仍有独立运维实例、附加配置或已启用的 Socket，请按应用卸载流程处理')
    if any(path.parent == UNITS for path in present):
        systemctl('show', '--property=Version', '--value', capture=True)
    if not apply:
        return
    for path in present:
        path.unlink()
    if REGISTRY in directories:
        lock.unlink(missing_ok=True)
    for directory in directories:
        directory.rmdir()
    if any(path.parent == UNITS for path in present):
        systemctl('daemon-reload')
    print('独立运维 Shell 的准备期文件已清理')


def main():
    args = sys.argv[1:]
    if args == ['verify']:
        verify()
        return
    if os.geteuid() != 0:
        raise PermissionError('需要 root 执行')
    if args in (['cleanup-check'], ['cleanup']):
        cleanup(args == ['cleanup'])
        return
    trusted(REGISTRY, True)
    with os.fdopen(os.open(REGISTRY / '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args == ['sync']:
            sync()
        elif len(args) == 2 and args[0] == 'grant':
            grant(int(args[1]))
        elif len(args) == 2 and args[0] == 'refresh':
            grant(int(args[1]), skip_legacy_workers=True)
        elif len(args) == 3 and args[0] == 'revoke':
            revoke(int(args[1]), args[2])
        else:
            raise ValueError('固定运维授权参数无效')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit('独立运维 Shell 操作未完成：' + str(error))
