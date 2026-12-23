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
SYSTEMCTL = '/usr/bin/systemctl'
CUSTOMER = re.compile(r'codex-user-[a-z][a-z0-9-]{0,20}')
MARKER = 'codex-cli-helper: project-services-v1'


def trusted(file, directory=False):
    meta = file.lstat()
    kind = stat.S_ISDIR if directory else stat.S_ISREG
    if not kind(meta.st_mode) or meta.st_uid != 0 or meta.st_mode & 0o022:
        raise PermissionError('root 管理路径不可信')


def systemctl(*args):
    subprocess.run([SYSTEMCTL, *args], check=True, timeout=45)


def units(name):
    return ('codexch-customer-shelld@' + name + '.socket', 'codexch-customer-shelld@' + name + '.service')


def grant(uid, *, skip_legacy_workers=False):
    if not 1000 <= uid < 65534:
        raise ValueError('拒绝系统 UID')
    trusted(WORKERS, True)
    source = WORKERS / (str(uid) + '.json')
    trusted(source)
    worker = json.loads(source.read_text())
    target = pwd.getpwuid(uid)
    if skip_legacy_workers and not target.pw_name.startswith('codex-user-') and target.pw_gecos != 'Codex Web customer':
        return
    deploy = pwd.getpwnam('codex-web-deploy')
    if not (worker.get('uid') == uid and worker.get('managedBy') == MARKER and CUSTOMER.fullmatch(target.pw_name)
            and target.pw_gecos == 'Codex Web customer' and target.pw_dir == worker.get('homeDir')
            and target.pw_dir == '/home/' + target.pw_name and target.pw_shell == '/bin/bash'
            and uid != deploy.pw_uid and 1000 <= target.pw_gid < 65534
            and grp.getgrgid(target.pw_gid).gr_name == target.pw_name
            and set(os.getgrouplist(target.pw_name, target.pw_gid)) == {target.pw_gid}):
        raise PermissionError('目标不是已登记的受管客户')
    home = Path(target.pw_dir).lstat()
    if not stat.S_ISDIR(home.st_mode) or (home.st_uid, home.st_gid, stat.S_IMODE(home.st_mode)) != (uid, target.pw_gid, 0o700):
        raise PermissionError('客户 HOME 身份不符合约束')
    destination = REGISTRY / (target.pw_name + '.json')
    identity = {'uid': uid, 'gid': target.pw_gid, 'deployment': deploy.pw_uid, 'device': home.st_dev, 'inode': home.st_ino}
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
    systemctl('enable', '--now', units(target.pw_name)[0])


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


def main():
    if os.geteuid() != 0:
        raise PermissionError('需要 root 执行')
    trusted(REGISTRY, True)
    with os.fdopen(os.open(REGISTRY / '.lock', os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW, 0o600), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        args = sys.argv[1:]
        if args == ['sync']:
            sync()
        elif len(args) == 2 and args[0] == 'grant':
            grant(int(args[1]))
        elif len(args) == 3 and args[0] == 'revoke':
            revoke(int(args[1]), args[2])
        else:
            raise ValueError('固定运维授权参数无效')


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.SubprocessError) as error:
        sys.exit('运维授权未完成：' + str(error))
