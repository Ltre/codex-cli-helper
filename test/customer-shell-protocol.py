import importlib.util
import json
import os
import pwd
import socket
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from types import SimpleNamespace

source = Path(sys.argv.pop(1)).resolve()
spec = importlib.util.spec_from_file_location('customer_shell', source)
shell = importlib.util.module_from_spec(spec)
spec.loader.exec_module(shell)


class Protocol(unittest.TestCase):
    def exchange(self, request, data=None, approved=True):
        with tempfile.TemporaryDirectory() as home:
            real = pwd.getpwuid(os.getuid())
            target = SimpleNamespace(pw_name=real.pw_name, pw_dir=home, pw_shell=real.pw_shell)
            reader, listener = socket.socketpair()
            with reader:
                reader.settimeout(8)
                thread = threading.Thread(target=shell.serve, args=(listener, target, os.getuid() if approved else os.getuid() + 1))
                thread.start()
                if approved:
                    shell.send(reader, b'J', json.dumps(request).encode())
                    if data:
                        shell.send(reader, b'I', data)
                    if request['mode'] == 'exec':
                        try:
                            shell.send(reader, b'F')
                        except BrokenPipeError:
                            pass
                captured = {b'O': bytearray(), b'E': bytearray()}
                while True:
                    kind, value = shell.receive(reader)
                    if kind == b'X':
                        thread.join(timeout=4)
                        self.assertFalse(thread.is_alive())
                        return captured, int(value)
                    captured[kind].extend(value)

    def test_exec(self):
        captured, status = self.exchange({'mode': 'exec', 'timeout': 5,
            'argv': ['/bin/bash', '-c', 'cat; printf err >&2; exit 7']}, b'exact\n')
        self.assertEqual(captured[b'O'], b'exact\n')
        self.assertEqual(captured[b'E'], b'err')
        self.assertEqual(status, 7)

    def test_deadline(self):
        _, status = self.exchange({'mode': 'exec', 'timeout': 1, 'argv': ['/bin/sleep', '30']})
        self.assertEqual(status, 124)

    def test_wrong_peer(self):
        output, status = self.exchange({'mode': 'exec', 'timeout': 4, 'argv': ['/bin/echo', 'never']}, approved=False)
        self.assertEqual(output[b'O'], b'')
        self.assertEqual(status, 1)

    def test_pty(self):
        output, status = self.exchange({'mode': 'pty', 'term': 'xterm'},
            b'test -t 0 && printf "PTY available\\n"; exit 9\n')
        self.assertIn(b'PTY available\r\n', output[b'O'])
        self.assertEqual(status, 9)


if __name__ == '__main__':
    unittest.main()
