import argparse
import errno
import fcntl
import json
import os
import pty
import pwd
import re
import select
import signal
import socket
import stat
import struct
import subprocess
import sys
import termios
import threading
import time
import tty
from pathlib import Path


SOCKETS = Path('/run/codexch-customer-shelld')
REGISTRY = Path('/etc/codexch-customer-shelld')
NAME = re.compile(r'codex-user-[a-z0-9_-]{1,21}')
HEADER = struct.Struct('!cI')
LIMIT = 65536
ACTIONS = {'INT': signal.SIGINT, 'TERM': signal.SIGTERM, 'HUP': signal.SIGHUP}


def read_exact(connection, size):
    value = bytearray()
    while len(value) < size:
        chunk = connection.recv(size - len(value))
        if not chunk:
            raise EOFError()
        value.extend(chunk)
    return bytes(value)


def receive(connection):
    kind, size = HEADER.unpack(read_exact(connection, HEADER.size))
    if size > LIMIT:
        raise ValueError('消息超出限制')
    return kind, read_exact(connection, size)


def send(connection, kind, data=b''):
    if len(data) > LIMIT:
        raise ValueError('消息超出限制')
    connection.sendall(HEADER.pack(kind, len(data)) + data)


def resize(fd, data):
    rows, cols = struct.unpack('!HH', data)
    if not (0 < rows <= 4096 and 0 < cols <= 4096):
        raise ValueError('无效的终端尺寸')
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def trusted_target(name):
    if not NAME.fullmatch(name):
        raise ValueError('客户账号无效')
    parent = REGISTRY.lstat()
    if not stat.S_ISDIR(parent.st_mode) or parent.st_uid != 0 or parent.st_mode & 0o022:
        raise PermissionError('授权目录无效')
    with os.fdopen(os.open(REGISTRY / (name + '.json'), os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as file:
        info = os.fstat(file.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022 or info.st_size > 4096:
            raise PermissionError('授权记录无效')
        grant = json.load(file)
    account = pwd.getpwnam(name)
    deploy = pwd.getpwnam('codex-web-deploy')
    home = Path(account.pw_dir).lstat()
    if (grant != {'uid': account.pw_uid, 'gid': account.pw_gid, 'deployment': deploy.pw_uid,
                  'device': home.st_dev, 'inode': home.st_ino} or account.pw_uid != os.getuid()
            or account.pw_gid != os.getgid() or account.pw_uid < 1000 or deploy.pw_uid == account.pw_uid
            or account.pw_dir != '/home/' + name or account.pw_shell != '/bin/bash'
            or not stat.S_ISDIR(home.st_mode) or home.st_uid != account.pw_uid):
        raise PermissionError('客户身份与运维授权不一致')
    return account, deploy.pw_uid


def request(connection):
    kind, raw = receive(connection)
    if kind != b'J':
        raise ValueError('请求类型无效')
    command = json.loads(raw)
    if not isinstance(command, dict):
        raise ValueError('请求无效')
    if command.get('mode') == 'pty':
        term = command.get('term', '')
        if not isinstance(term, str) or not re.fullmatch(r'[a-zA-Z0-9_.+-]{1,64}', term):
            raise ValueError('终端类型无效')
        return command
    args, timeout = command.get('argv'), command.get('timeout')
    if (command.get('mode') == 'exec' and isinstance(args, list) and 0 < len(args) <= 256
            and all(isinstance(arg, str) and '\x00' not in arg for arg in args) and args[0]
            and type(timeout) is int and 1 <= timeout <= 1800):
        return command
    raise ValueError('EXEC 参数无效')


def close_session(child):
    if child is None:
        return
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            break
        if sig == signal.SIGTERM:
            try:
                child.wait(timeout=0.5)
            except subprocess.TimeoutExpired:
                pass
    child.wait()


def serve(connection, target, deployment):
    child = None
    master = None
    input_thread = None
    done = threading.Event()
    status = 1
    peer = struct.unpack('3i', connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1]
    try:
        connection.settimeout(4)
        if peer != deployment:
            raise PermissionError('调用身份未经授权')
        config = request(connection)
        interactive = config['mode'] == 'pty'
        print('open uid={} target={} mode={}'.format(peer, target.pw_name, config['mode']), flush=True)
        environment = {'HOME': target.pw_dir, 'CODEX_HOME': target.pw_dir + '/.codex',
                       'USER': target.pw_name, 'LOGNAME': target.pw_name, 'SHELL': target.pw_shell,
                       'PATH': '/usr/local/bin:/usr/bin:/bin', 'LANG': 'C.UTF-8'}
        if interactive:
            environment['TERM'] = config['term']
            master, slave = pty.openpty()
            try:
                child = subprocess.Popen([sys.executable, '-I', __file__, '--pty-child'],
                    stdin=slave, stdout=slave, stderr=slave, cwd=target.pw_dir, env=environment)
            finally:
                os.close(slave)
            input_fd, outputs = master, {master: b'O'}
        else:
            child = subprocess.Popen(config['argv'], cwd=target.pw_dir, env=environment,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, start_new_session=True)
            input_fd = child.stdin.fileno()
            outputs = {child.stdout.fileno(): b'O', child.stderr.fileno(): b'E'}
        os.set_blocking(input_fd, False)
        deadline = time.monotonic() + (8 * 3600 if interactive else config['timeout'])
        disconnected = threading.Event()
        input_closed = False
        connection.settimeout(None)

        def input_frames():
            nonlocal input_closed
            try:
                while not done.is_set():
                    kind, data = receive(connection)
                    if kind == b'I' and not input_closed:
                        while data and not done.is_set():
                            if select.select([], [input_fd], [], 0.25)[1]:
                                try:
                                    data = data[os.write(input_fd, data):]
                                except BlockingIOError:
                                    pass
                                except BrokenPipeError:
                                    input_closed = True
                                    break
                    elif kind == b'F' and not data:
                        if not input_closed:
                            input_closed = True
                            if interactive:
                                try:
                                    os.write(input_fd, b'\x04')
                                except BlockingIOError:
                                    pass
                            else:
                                child.stdin.close()
                    elif kind == b'I' and input_closed:
                        continue
                    elif kind == b'W' and interactive and len(data) == 4:
                        resize(master, data)
                    elif kind == b'S' and data.decode('ascii') in ACTIONS:
                        os.killpg(child.pid, ACTIONS[data.decode('ascii')])
                    else:
                        break
            except (OSError, EOFError, ValueError):
                pass
            finally:
                disconnected.set()

        input_thread = threading.Thread(target=input_frames, daemon=True)
        input_thread.start()
        connection.setsockopt(socket.SOL_SOCKET, socket.SO_SNDTIMEO, struct.pack('ll', 4, 0))
        while outputs or child.poll() is None:
            if disconnected.is_set():
                return
            if time.monotonic() >= deadline:
                status = 124
                break
            for fd in select.select(list(outputs), [], [], 0.25)[0]:
                try:
                    data = os.read(fd, LIMIT)
                except BlockingIOError:
                    continue
                except OSError as error:
                    if not interactive or error.errno != errno.EIO:
                        raise
                    data = b''
                if data:
                    send(connection, outputs[fd], data)
                else:
                    del outputs[fd]
        else:
            code = child.wait()
            status = 128 - code if code < 0 else code
        send(connection, b'X', str(status).encode())
    except (ValueError, PermissionError, OSError, EOFError) as error:
        try:
            # Do not echo argv or remote filesystem paths.
            send(connection, b'E', ('运维请求失败：' + type(error).__name__ + '\n').encode())
            send(connection, b'X', b'1')
        except OSError:
            pass
    finally:
        done.set()
        try:
            connection.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        if input_thread:
            input_thread.join(timeout=0.6)
        try:
            close_session(child)
        finally:
            if master is not None:
                os.close(master)
            if child is not None:
                for stream in (child.stdin, child.stdout, child.stderr):
                    if stream is not None:
                        stream.close()
            connection.close()
        print('close uid={} target={} status={}'.format(peer, target.pw_name, status), flush=True)


def daemon(name):
    target, deployment = trusted_target(name)
    if os.environ.get('LISTEN_PID') != str(os.getpid()) or os.environ.get('LISTEN_FDS') != '1':
        raise PermissionError('仅接受 systemd 传入的监听套接字')
    with socket.socket(fileno=3) as listener:
        if (listener.family != socket.AF_UNIX or listener.getsockname() != str(SOCKETS / (name + '.sock'))
                or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)):
            raise PermissionError('运维套接字身份无效')
        listener.settimeout(2)
        clients, last = [], time.monotonic()
        while True:
            clients = [client for client in clients if client.is_alive()]
            if clients:
                last = time.monotonic()
            elif time.monotonic() - last >= 30:
                return
            try:
                connection, _ = listener.accept()
            except socket.timeout:
                continue
            if len(clients) >= 4:
                connection.close()
                continue
            client = threading.Thread(target=serve, args=(connection, target, deployment))
            client.start()
            clients.append(client)


def client():
    parser = argparse.ArgumentParser(prog='codexch-customer-shell')
    parser.add_argument('--timeout', type=int, default=300)
    parser.add_argument('customer')
    parser.add_argument('command', nargs=argparse.REMAINDER)
    args = parser.parse_args()
    command = args.command
    if command and command[0] == '--':
        command = command[1:]
    interactive = not command
    if not NAME.fullmatch(args.customer) or not 1 <= args.timeout <= 1800:
        parser.error('客户名称或超时无效')
    fd = sys.stdin.fileno()
    if interactive and not os.isatty(fd):
        parser.error('交互模式需要本地终端，非交互请指定命令')
    config = {'mode': 'pty', 'term': os.environ.get('TERM', 'xterm')} if interactive else {
        'mode': 'exec', 'argv': command, 'timeout': args.timeout}
    changes = []
    active_signals = dict(ACTIONS)
    if interactive:
        active_signals['WINCH'] = signal.SIGWINCH
    handlers = {sig: signal.signal(sig, lambda number, _frame: changes.append(number)) for sig in active_signals.values()}
    saved = termios.tcgetattr(fd) if interactive else None
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
            connection.connect(str(SOCKETS / (args.customer + '.sock')))
            send(connection, b'J', json.dumps(config, ensure_ascii=True).encode())
            reading = [connection, fd]
            if interactive:
                tty.setraw(fd)
                changes.append(signal.SIGWINCH)
            while True:
                while changes:
                    number = changes.pop(0)
                    if number == signal.SIGWINCH:
                        width, height = os.get_terminal_size(fd)
                        send(connection, b'W', struct.pack('!HH', height, width))
                    else:
                        label = next(label for label, sig in ACTIONS.items() if sig == number)
                        send(connection, b'S', label.encode())
                ready, _, _ = select.select(reading, [], [], 0.25)
                if connection in ready:
                    kind, data = receive(connection)
                    if kind == b'X':
                        return int(data)
                    if kind not in (b'O', b'E'):
                        raise ValueError('无效的运维响应')
                    output = sys.stdout.buffer if kind == b'O' else sys.stderr.buffer
                    output.write(data)
                    output.flush()
                if fd in ready:
                    data = os.read(fd, LIMIT)
                    send(connection, b'I' if data else b'F', data)
                    if not data:
                        reading.remove(fd)
    finally:
        if saved is not None:
            termios.tcsetattr(fd, termios.TCSAFLUSH, saved)
        for sig, handler in handlers.items():
            signal.signal(sig, handler)


if __name__ == '__main__':
    try:
        if Path(sys.argv[0]).name == 'codexch-customer-shell':
            sys.exit(client())
        if sys.argv[1:] == ['--pty-child']:
            os.setsid()
            fcntl.ioctl(0, termios.TIOCSCTTY, 0)
            os.execve('/bin/bash', ['bash', '-l'], os.environ)
        if len(sys.argv) != 2:
            raise ValueError('实例缺少客户账号')
        daemon(sys.argv[1])
    except (OSError, ValueError, EOFError, KeyError) as error:
        print('运维连接未完成：' + type(error).__name__, file=sys.stderr)
        sys.exit(1)
