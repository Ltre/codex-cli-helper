#!/usr/bin/python3 -I
# Managed by codex-cli-helper: constrained customer cleanup v1
"""Root-only implementation called by the fixed manage-services entry. No shell eval."""
import hashlib
import json
import os
import pathlib
import pwd
import grp
import re
import shutil
import stat
import sqlite3
import subprocess
import sys
import time

ROOT = pathlib.Path('/opt/codex-web-provision')
MARKER = 'Codex Web customer'
SAFE_FS = {'ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs', 'overlay', 'tmpfs', 'vfat', 'exfat', 'squashfs'}

def require(ok, message):
    if not ok:
        raise RuntimeError(message)

def trusted(p, directory=True):
    p = pathlib.Path(p)
    s = p.lstat()
    require(not stat.S_ISLNK(s.st_mode) and (stat.S_ISDIR(s.st_mode) if directory else stat.S_ISREG(s.st_mode)) and s.st_uid == 0 and s.st_gid == 0 and not s.st_mode & 0o022, 'root管理路径不可信')

def account(uid):
    require(isinstance(uid, int) and 1000 <= uid < 65534, '拒绝系统UID')
    a = pwd.getpwuid(uid)
    require(re.fullmatch(r'codex-user-[a-z][a-z0-9-]{0,20}', a.pw_name) and a.pw_gecos == MARKER, '不是本系统标记的客户账号')
    require(a.pw_dir == '/home/' + a.pw_name and a.pw_shell == '/bin/bash', '客户HOME或Shell不符')
    require(1000 <= a.pw_gid < 65534 and grp.getgrgid(a.pw_gid).gr_name == a.pw_name and os.getgrouplist(a.pw_name, a.pw_gid) == [a.pw_gid], '客户私有组/附加组不符')
    s = pathlib.Path(a.pw_dir).lstat()
    require(stat.S_ISDIR(s.st_mode) and not stat.S_ISLNK(s.st_mode) and s.st_uid == uid and s.st_gid == a.pw_gid and stat.S_IMODE(s.st_mode) == 0o700, '客户HOME元数据不符')
    return a

def command(args, accepted=(0,), timeout=60):
    result = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=timeout)
    require(result.returncode in accepted, '系统检查/清理命令失败，未继续后续步骤')
    return result.stdout

def mounts():
    result, unknown = set(), []
    for line in pathlib.Path('/proc/self/mountinfo').read_text().splitlines():
        left, right = line.split(' - ', 1); fs = right.split()[0]
        point = re.sub(r'\\([0-7]{3})', lambda m: chr(int(m[1], 8)), left.split()[4])
        if point == '/' or not any(point == root or point.startswith(root + '/') for root in ['/proc', '/sys', '/dev', '/run']):
            if fs in SAFE_FS:
                result.add(point)
            elif fs not in {'autofs', 'cgroup', 'cgroup2', 'securityfs', 'debugfs', 'tracefs', 'pstore', 'configfs', 'fusectl', 'hugetlbfs', 'mqueue'}:
                unknown.append(point)
    return sorted(result), sorted(set(unknown))

def inspect(uid):
    for p in ['/', '/opt', ROOT, '/home', '/etc', '/etc/systemd/system']:
        trusted(p)
    a = account(uid); home = pathlib.Path(a.pw_dir); blockers = []
    database = pathlib.Path('/var/lib/codex-web-monitor/accounts.sqlite')
    if os.path.lexists(database):
        require(database.is_file() and not database.is_symlink(), '账号数据库路径不安全')
        with sqlite3.connect('file:/var/lib/codex-web-monitor/accounts.sqlite?mode=ro', uri=True) as db:
            if db.execute('SELECT id FROM accounts WHERE worker_uid=? LIMIT 1', (uid,)).fetchone():
                blockers.append('Linux账号仍与Web账号绑定，请先解绑')
    mounted, unknown = mounts()
    owned = []
    if unknown:
        blockers.append('存在未覆盖文件系统：' + ', '.join(unknown))
    # find never follows symlinks and never crosses each scanned mount.
    for mount in mounted:
        data = command(['/usr/bin/find', mount, '-xdev', '(', '-uid', str(uid), '-o', '-gid', str(a.pw_gid), ')', '-printf', '%p\\0'], timeout=120)
        owned.extend(os.fsdecode(item) for item in data.split(b'\0') if item)
    owned = sorted(set(owned))
    outside = [p for p in owned if p != str(home) and not p.startswith(str(home) + '/')]
    home_data = command(['/usr/bin/find', str(home), '-xdev', '-printf', '%p\\0'], timeout=60)
    home_entries = sorted(os.fsdecode(item) for item in home_data.split(b'\0') if item)
    if len(home_entries) > 2000:
        blockers.append('HOME残留超过2000项，请管理员分批核对后再清理；当前预览已截断')
    if outside:
        blockers.append('HOME之外仍有该UID文件；本工具不会猜测删除归属，请管理员先处理后重新扫描')
    if any(p != str(home) and p.startswith(str(home) + '/') for p in mounted):
        blockers.append('HOME内存在子挂载，禁止递归清理')
    processes = []
    for p in pathlib.Path('/proc').iterdir():
        if not p.name.isdecimal():
            continue
        try:
            status = (p/'status').read_text(); ids = re.search(r'^Uid:\s+([0-9]+)\s+([0-9]+)', status, re.M)
            if ids and uid in (int(ids[1]), int(ids[2])):
                processes.append({'pid': int(p.name), 'name': (p/'comm').read_text().strip()})
        except (FileNotFoundError, ProcessLookupError):
            pass
    # Only the known Worker may be stopped automatically. Other live work must be closed explicitly.
    worker_pid = command(['/usr/bin/systemctl', 'show', '-p', 'MainPID', '--value', f'codex-web-worker@{uid}.service']).decode().strip()
    other_processes = [p for p in processes if str(p['pid']) != worker_pid]
    if other_processes:
        blockers.append('仍有非Worker客户进程，请先结束对应客户会话后重新扫描')
    config = pathlib.Path(f'/etc/codex-web-monitor/workers/{uid}.json')
    dropin = pathlib.Path(f'/etc/systemd/system/codex-web-worker@{uid}.service.d')
    known = []
    if os.path.lexists(config):
        trusted(config.parent); trusted(config, False)
        obj = json.loads(config.read_text())
        require(obj.get('uid') == uid and obj.get('homeDir') == str(home) and obj.get('managedBy') == 'codex-cli-helper: project-services-v1', 'Worker配置归属不符')
        known.append(str(config))
    if os.path.lexists(dropin):
        trusted(dropin); entries = list(dropin.iterdir())
        require(all(p.name == 'paths.conf' for p in entries), '有未知Worker drop-in，停止清理')
        for p in entries:
            trusted(p, False); require('# Managed by codex-cli-helper: project-services-v1' in p.read_text(), 'Worker drop-in不属于本系统')
            known.append(str(p))
    for folder in ['/etc/systemd/system', '/run/systemd/system', '/usr/lib/systemd/system', '/lib/systemd/system']:
        for suffix in ['service', 'socket']:
            instance = pathlib.Path(folder)/f'codex-web-worker@{uid}.{suffix}'
            if os.path.lexists(instance):
                blockers.append('存在具体Worker实例单元，需管理员核对：' + str(instance))
    for p in [f'/var/mail/{a.pw_name}', f'/var/spool/mail/{a.pw_name}', f'/var/spool/cron/crontabs/{a.pw_name}', f'/var/spool/cron/{a.pw_name}', f'/var/lib/systemd/linger/{a.pw_name}', f'/run/user/{uid}']:
        if os.path.lexists(p):
            blockers.append('存在额外账号残留，需管理员先处理：' + p)
    return a, {'home': str(home), 'homeEntries': home_entries[:2000], 'ownedEntries': len(owned), 'outsideHome': outside[:200], 'workerFiles': known, 'workerSocket': f'/run/codex-web-monitor/worker-{uid}.sock', 'processes': processes, 'scannedMounts': mounted, 'unscannedMounts': unknown}, blockers

def main():
    require(os.geteuid() == 0 and len(sys.argv) in (3, 4), '仅供root固定服务入口调用')
    mode, text = sys.argv[1:3]
    require(mode in ('scan', 'delete') and re.fullmatch(r'[1-9][0-9]{3,4}', text), '请求无效')
    uid = int(text); a, residuals, blockers = inspect(uid)
    store = ROOT/'.customer-plans'
    if not store.exists():
        store.mkdir(mode=0o700)
    trusted(store)
    filename = store/(text + '.json')
    require(not filename.is_symlink(), '扫描记录为链接')
    fingerprint = hashlib.sha256(json.dumps({'name': a.pw_name, 'uid': uid, 'gid': a.pw_gid, 'homeInode': pathlib.Path(a.pw_dir).stat().st_ino, 'homeEntries': residuals['homeEntries'], 'outside': residuals['outsideHome'], 'mounts': residuals['scannedMounts'], 'workerFiles': residuals['workerFiles']}, sort_keys=True).encode()).hexdigest()
    if mode == 'scan':
        require(len(sys.argv) == 3, '扫描不接受确认参数')
        token = os.urandom(32).hex()
        plan = {'uid': uid, 'name': a.pw_name, 'fingerprint': fingerprint, 'token': token, 'expires': time.time() + 600}
        flags = os.O_WRONLY | os.O_CREAT | os.O_TRUNC | os.O_NOFOLLOW
        with os.fdopen(os.open(filename, flags, 0o600), 'w') as f:
            json.dump(plan, f)
        print(json.dumps({'uid': uid, 'username': a.pw_name, 'residuals': residuals, 'blockers': blockers, 'confirmation': token if not blockers else None}, ensure_ascii=False))
        return
    require(len(sys.argv) == 4 and re.fullmatch(r'[0-9a-f]{64}', sys.argv[3]), '删除需要扫描确认值')
    trusted(filename, False); plan = json.loads(filename.read_text())
    require(plan['token'] == sys.argv[3] and plan['expires'] > time.time() and plan['fingerprint'] == fingerprint and plan['name'] == a.pw_name and not blockers, '扫描已过期或状态改变，请重新扫描核对')
    # Consume confirmation before mutations; errors require a fresh scan, never a blind retry.
    filename.unlink()
    command(['/usr/bin/systemctl', 'stop', f'codex-web-worker@{uid}.socket', f'codex-web-worker@{uid}.service'], accepted=(0, 5))
    command(['/usr/bin/systemctl', 'disable', f'codex-web-worker@{uid}.socket'], accepted=(0, 1, 5))
    a2, residuals2, blockers2 = inspect(uid)
    require(not blockers2 and not residuals2['processes'] and a2.pw_name == a.pw_name, '停止Worker后状态改变，未删除账号，请重新扫描')
    for p in residuals2['workerFiles']:
        pathlib.Path(p).unlink()
    dropin = pathlib.Path(f'/etc/systemd/system/codex-web-worker@{uid}.service.d')
    if dropin.exists():
        dropin.rmdir()
    # GNU userdel -r handles HOME/mail using the validated fixed passwd identity; no shell interpolation.
    require(shutil.rmtree.avoids_symlink_attacks, '系统不支持安全HOME删除')
    command(['/usr/sbin/userdel', '--', a.pw_name])
    require(not any(p.pw_uid == uid for p in pwd.getpwall()), 'UID已复用，保留HOME并停止')
    home = pathlib.Path(a.pw_dir)
    require(home.parent == pathlib.Path('/home') and home.name == a.pw_name and not home.is_symlink(), 'HOME路径已改变，停止')
    shutil.rmtree(home)
    try:
        group = grp.getgrgid(a.pw_gid)
        require(group.gr_name == a.pw_name and not group.gr_mem and not any(p.pw_gid == a.pw_gid for p in pwd.getpwall()), '组仍被使用，保留')
        command(['/usr/sbin/groupdel', '--', a.pw_name])
    except KeyError:
        pass
    command(['/usr/bin/systemctl', 'daemon-reload'])
    print(json.dumps({'deleted': True, 'username': a.pw_name, 'uid': uid, 'globalDatabaseAndOtherCustomersUntouched': True}))

if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        # Fixed messages, never account credentials, command stdout/stderr or tracebacks.
        print(json.dumps({'error': str(e) if isinstance(e, RuntimeError) else '客户清理未完成，请核对账号状态后重新扫描'}, ensure_ascii=False))
        sys.exit(1)
