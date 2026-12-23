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
import signal
import select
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

def bound(uid):
    database = pathlib.Path('/var/lib/codex-web-monitor/accounts.sqlite')
    if not os.path.lexists(database):
        return False
    require(database.is_file() and not database.is_symlink(), '账号数据库路径不安全')
    with sqlite3.connect('file:/var/lib/codex-web-monitor/accounts.sqlite?mode=ro', uri=True) as db:
        if db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='environment_bindings'").fetchone():
            if db.execute('SELECT 1 FROM environment_bindings WHERE uid=? LIMIT 1', (uid,)).fetchone():
                return True
        return bool(db.execute('SELECT id FROM accounts WHERE worker_uid=? LIMIT 1', (uid,)).fetchone())

def process_info(pid, uid):
    proc = pathlib.Path('/proc')/str(pid)
    status = dict(line.split(':', 1) for line in (proc/'status').read_text(errors='replace').splitlines() if ':' in line)
    credentials = [int(value) for value in status['Uid'].split()]
    if uid not in credentials:
        return None
    fields = (proc/'stat').read_text().rsplit(')', 1)[1].split()
    name = (proc/'comm').read_text(errors='replace').strip()[:80]
    cgroups = [line.split(':', 2)[-1] for line in (proc/'cgroup').read_text().splitlines()]
    worker = any(re.fullmatch(rf'/system\.slice/(?:system-codex(?:\\x2d|-)web(?:\\x2d|-)worker\.slice/)?codex-web-worker@{uid}\.service(?:/.*)?', group) for group in cgroups)
    customer_unit = 'codexch-customer-shelld@' + pwd.getpwuid(uid).pw_name + '.service'
    customer_shell = any(group.startswith('/system.slice/') and customer_unit in group.split('/') for group in cgroups)
    session = any(re.fullmatch(rf'/user\.slice/user-{uid}\.slice/session-[a-zA-Z0-9]+\.scope(?:/.*)?', group) for group in cgroups)
    privileged = credentials != [uid]*4 or any(int(status.get(capability, '0'), 16) for capability in ('CapPrm', 'CapEff', 'CapAmb'))
    zombie = fields[0] == 'Z'
    can_stop = (session or worker) and not privileged and not zombie and hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal')
    if customer_shell:
        description = '独立客户运维会话，删除该环境时会先关闭。'
    elif worker:
        description = '本项目 Worker 或其子进程。将停止该客户的 Worker 和监听 Socket，避免立即重启。该环境的任务和传输可能中断。'
    elif zombie:
        description = '已退出的僵尸进程；需要由父进程回收。'
    elif can_stop:
        description = '该客户登录会话中的进程。停止会中断该进程当前任务，未保存的数据可能丢失。'
    else:
        description = '系统、共享服务或无法确认的进程；请由服务器管理员核对。'
    return {'pid': pid, 'name': name, 'started': fields[19], 'worker': worker, 'customerShell': customer_shell,
            'canStop': can_stop, 'description': description}

def stop_process(uid, reference):
    pid_text, ticks = reference.split(':')
    pid = int(pid_text)
    account(uid)
    require(not bound(uid), '请先解除该 Linux 环境的 Web 绑定')
    require(hasattr(os, 'pidfd_open') and hasattr(signal, 'pidfd_send_signal'), '系统不支持安全定向停止')
    fd = os.pidfd_open(pid)
    try:
        record = process_info(pid, uid)
        require(record and record['started'] == ticks and record['canStop'], '进程已变化或不在允许停止的客户会话内')
        if record['worker']:
            require(not bound(uid), '请先解除该 Linux 环境的 Web 绑定')
            unit = f'codex-web-worker@{uid}.service'
            cgroup = command(['/usr/bin/systemctl', 'show', '-p', 'ControlGroup', '--value', unit]).decode().strip()
            current = (pathlib.Path('/proc')/str(pid)/'cgroup').read_text().splitlines()
            require(cgroup.endswith('/' + unit) and any(line.split(':', 2)[-1].startswith(cgroup + '/') or line.split(':', 2)[-1] == cgroup for line in current), 'Worker控制组已改变，请重新扫描')
            command(['/usr/bin/systemctl', 'stop', f'codex-web-worker@{uid}.socket', unit], accepted=(0, 5))
        else:
            signal.pidfd_send_signal(fd, signal.SIGTERM)
        wait = select.poll()
        wait.register(fd, select.POLLIN)
        stopped = bool(wait.poll(3000))
        print(json.dumps({'pid': pid, 'stopped': stopped}))
    finally:
        os.close(fd)

def progress(stage):
    print('CODEX_CUSTOMER_PROGRESS ' + stage, file=sys.stderr, flush=True)


def inspect(uid):
    for p in ['/', '/opt', ROOT, '/home', '/etc', '/etc/systemd/system']:
        trusted(p)
    a = account(uid); home = pathlib.Path(a.pw_dir); blockers = []
    if bound(uid):
        blockers.append('Linux账号仍与Web账号绑定，请先解绑')
    progress('mounts')
    mounted, unknown = mounts()
    owned = []
    if unknown:
        blockers.append('存在未覆盖文件系统：' + ', '.join(unknown))
    # Keep the full mount scan, and visit the customer HOME only in its own pass.
    for index, mount in enumerate(mounted, 1):
        progress(f'owned {index}/{len(mounted)}')
        data = command(['/usr/bin/find', mount, '-xdev', '(', '-path', str(home), '-prune', '-o',
                        '(', '-uid', str(uid), '-o', '-gid', str(a.pw_gid), ')', '-printf', '%p\\0', ')'], timeout=120)
        owned.extend(os.fsdecode(item) for item in data.split(b'\0') if item)
    progress('home')
    home_data = command(['/usr/bin/find', str(home), '-xdev', '-printf', '%U\\0%G\\0%p\\0'], timeout=60)
    fields = home_data.split(b'\0')
    home_entries = []
    for owner, group, name in zip(fields[0::3], fields[1::3], fields[2::3]):
        entry = os.fsdecode(name)
        home_entries.append(entry)
        if owner == str(uid).encode() or group == str(a.pw_gid).encode():
            owned.append(entry)
    home_entries.sort()
    owned = sorted(set(owned))
    outside = [p for p in owned if p != str(home) and not p.startswith(str(home) + '/')]
    oversized = len(json.dumps(home_entries, ensure_ascii=True).encode()) > 1024 * 1024
    if oversized:
        blockers.append('HOME清单超过1 MiB，无法完整显示。请先核对大型目录后重新扫描。')
    if outside:
        blockers.append('HOME之外仍有该UID文件；本工具不会猜测删除归属，请管理员先处理后重新扫描')
    if any(p != str(home) and p.startswith(str(home) + '/') for p in mounted):
        blockers.append('HOME内存在子挂载，禁止递归清理')
    progress('processes')
    processes = []
    for p in pathlib.Path('/proc').iterdir():
        if not p.name.isdecimal():
            continue
        try:
            info = process_info(int(p.name), uid)
            if info:
                processes.append(info)
        except (FileNotFoundError, ProcessLookupError):
            pass
    other_processes = [p for p in processes if not p['worker'] and not p['customerShell']]
    if other_processes:
        blockers.append('仍有非Worker客户进程，请先结束对应客户会话后重新扫描')
    progress('worker')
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
    return a, {'home': str(home), 'homeEntries': home_entries[:2000] if oversized else home_entries,
               'homeEntryCount': len(home_entries), 'ownedEntries': len(owned), 'outsideHome': outside[:200], 'workerFiles': known,
               'workerSocket': f'/run/codex-web-monitor/worker-{uid}.sock', 'processes': processes, 'scannedMounts': mounted,
               'unscannedMounts': unknown}, blockers

def main():
    require(os.geteuid() == 0 and len(sys.argv) in (3, 4), '仅供root固定服务入口调用')
    mode, text = sys.argv[1:3]
    require(mode in ('scan', 'delete', 'stop') and re.fullmatch(r'[1-9][0-9]{3,4}', text), '请求无效')
    uid = int(text)
    if mode == 'stop':
        require(len(sys.argv) == 4 and re.fullmatch(r'[1-9][0-9]{0,8}:[0-9]{1,16}', sys.argv[3]), '进程参数无效')
        stop_process(uid, sys.argv[3])
        return
    a, residuals, blockers = inspect(uid)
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
    provision = pathlib.Path('/usr/local/lib/codexch-customer-shell/provision')
    if os.path.lexists(provision):
        trusted(provision.parent)
        trusted(provision, False)
        command([str(provision), 'revoke', str(uid), a.pw_name])
    progress('stop-worker')
    command(['/usr/bin/systemctl', 'stop', f'codex-web-worker@{uid}.socket', f'codex-web-worker@{uid}.service'], accepted=(0, 5))
    command(['/usr/bin/systemctl', 'disable', f'codex-web-worker@{uid}.socket'], accepted=(0, 1, 5))
    progress('rescan')
    a2, residuals2, blockers2 = inspect(uid)
    require(not blockers2 and not residuals2['processes'] and a2.pw_name == a.pw_name and
            residuals2['homeEntries'] == residuals['homeEntries'] and residuals2['workerFiles'] == residuals['workerFiles'],
            '停止Worker后状态改变，未删除账号，请重新扫描')
    progress('remove-worker')
    for p in residuals2['workerFiles']:
        pathlib.Path(p).unlink()
    dropin = pathlib.Path(f'/etc/systemd/system/codex-web-worker@{uid}.service.d')
    if dropin.exists():
        dropin.rmdir()
    # GNU userdel -r handles HOME/mail using the validated fixed passwd identity; no shell interpolation.
    require(shutil.rmtree.avoids_symlink_attacks, '系统不支持安全HOME删除')
    progress('remove-account')
    command(['/usr/sbin/userdel', '--', a.pw_name])
    require(not any(p.pw_uid == uid for p in pwd.getpwall()), 'UID已复用，保留HOME并停止')
    home = pathlib.Path(a.pw_dir)
    require(home.parent == pathlib.Path('/home') and home.name == a.pw_name and not home.is_symlink(), 'HOME路径已改变，停止')
    progress('remove-home')
    shutil.rmtree(home)
    try:
        group = grp.getgrgid(a.pw_gid)
        require(group.gr_name == a.pw_name and not group.gr_mem and not any(p.pw_gid == a.pw_gid for p in pwd.getpwall()), '组仍被使用，保留')
        command(['/usr/sbin/groupdel', '--', a.pw_name])
    except KeyError:
        pass
    progress('reload')
    command(['/usr/bin/systemctl', 'daemon-reload'])
    print(json.dumps({'deleted': True, 'username': a.pw_name, 'uid': uid, 'globalDatabaseAndOtherCustomersUntouched': True}))

if __name__ == '__main__':
    try:
        main()
    except Exception as e:
        # Fixed messages, never account credentials, command stdout/stderr or tracebacks.
        print(json.dumps({'error': str(e) if isinstance(e, RuntimeError) else '客户清理未完成，请核对账号状态后重新扫描'}, ensure_ascii=False))
        sys.exit(1)
