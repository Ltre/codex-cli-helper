"""Bridge a private stdin/stdout control stream to the current customer's PTY."""
import base64
import errno
import fcntl
import json
import os
import pwd
import select
import signal
import struct
import sys
import termios


def main():
    uid = os.getuid()
    if not 1000 <= uid < 65534 or uid != os.geteuid():
        raise SystemExit(1)
    account = pwd.getpwuid(uid)
    home = account.pw_dir
    if home != os.environ.get("HOME") or account.pw_shell != "/bin/bash":
        raise SystemExit(1)

    pid, master = os.forkpty()
    if pid == 0:
        os.chdir(home)
        os.environ.update(USER=account.pw_name, LOGNAME=account.pw_name, SHELL="/bin/bash")
        os.execl("/bin/bash", "-bash")

    buffer = bytearray()
    try:
        while True:
            ready, _, _ = select.select([0, master], [], [])
            if master in ready:
                try:
                    output = os.read(master, 8192)
                except OSError as error:
                    if error.errno != errno.EIO:
                        raise
                    break
                if not output:
                    break
                print(base64.b64encode(output).decode("ascii"), flush=True)
            if 0 in ready:
                chunk = os.read(0, 8192)
                if not chunk:
                    break
                buffer.extend(chunk)
                if len(buffer) > 65400:
                    break
                while b"\n" in buffer:
                    line, _, rest = buffer.partition(b"\n")
                    buffer = bytearray(rest)
                    command = json.loads(line)
                    if "input" in command:
                        data = command["input"].encode("utf-8")
                        while data:
                            data = data[os.write(master, data):]
                    else:
                        rows, cols = command["rows"], command["cols"]
                        fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
    finally:
        os.close(master)
        try:
            os.killpg(pid, signal.SIGHUP)
        except ProcessLookupError:
            pass
        os.waitpid(pid, os.WNOHANG)


if __name__ == "__main__":
    main()
