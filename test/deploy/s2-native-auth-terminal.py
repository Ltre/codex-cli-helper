"""Read-only VPS smoke test of the release CLI and customer PTY bridge.

TERMINAL_SOURCE is supplied by the repository runner. Real account credentials
and authorization codes are neither supplied nor printed.
"""
import base64
import hashlib
import json
import os
from pathlib import Path
import queue
import select
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import urlopen


def native_auth(project, directory):
    home = directory / "fixture-home"
    home.mkdir(mode=0o700)
    (home / ".codex").mkdir(mode=0o700)
    child = subprocess.Popen(
        [str(project / "runtime/bin/node"), str(project / "node_modules/@openai/codex/bin/codex.js"),
         "-c", 'sandbox_mode="danger-full-access"', "app-server", "--listen", "stdio://"],
        cwd=home, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        encoding="utf-8",
        env={"HOME": str(home), "CODEX_HOME": str(home / ".codex"),
             "PATH": str(project / "runtime/bin") + ":/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8", "TERM": "dumb"},
    )
    messages = queue.Queue()

    def read():
        for line in child.stdout:
            try:
                messages.put(json.loads(line))
            except json.JSONDecodeError:
                continue
        messages.put(None)

    threading.Thread(target=read, daemon=True).start()

    def rpc(id, method, params):
        child.stdin.write(json.dumps({"id": id, "method": method, "params": params}) + "\n")
        child.stdin.flush()
        deadline = time.monotonic() + 31
        while time.monotonic() < deadline:
            try:
                value = messages.get(timeout=max(0.01, deadline - time.monotonic()))
            except queue.Empty:
                raise TimeoutError(method) from None
            if value is None:
                raise ChildProcessError(method)
            if value.get("id") == id:
                return value
        raise TimeoutError(method)

    try:
        assert "result" in rpc(1, "initialize", {"clientInfo": {"name": "codex_fixture", "version": "1.0"}, "capabilities": {}})
        child.stdin.write('{"method":"initialized"}\n')
        child.stdin.flush()
        account = rpc(2, "account/read", {"refreshToken": False})["result"]
        assert account.get("account") is None and account["requiresOpenaiAuth"]
        result = rpc(3, "account/login/start", {"type": "chatgptDeviceCode"})
        if "error" in result:
            return {"initialize": "PASS", "emptyHome": "PASS", "deviceCode": "BLOCKED",
                    "errorCode": result.get("error", {}).get("code")}
        reply = result["result"]
        assert reply["type"] == "chatgptDeviceCode"
        assert reply["verificationUrl"].startswith("https://auth.openai.com/")
        assert reply["userCode"] and reply["loginId"]
        cancel = rpc(4, "account/login/cancel", {"loginId": reply["loginId"]})
        assert "result" in cancel
        return {"initialize": "PASS", "emptyHome": "PASS", "deviceCode": "PASS", "canceled": True}
    except (ChildProcessError, TimeoutError) as error:
        return {"deviceCode": "BLOCKED", "waitingFor": str(error), "cliExit": child.poll()}
    finally:
        child.terminate()
        try:
            child.wait(timeout=3)
        except subprocess.TimeoutExpired:
            child.kill()
            child.wait()


def terminal_roundtrip(directory):
    source = directory / "customer-terminal.py"
    source.write_bytes(base64.b64decode(TERMINAL_SOURCE))
    home = Path.home()
    child = subprocess.Popen(
        ["/usr/bin/python3", "-I", str(source)], stdin=subprocess.PIPE,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        env={"HOME": str(home), "CODEX_HOME": str(home / ".codex"), "TERM": "xterm-256color",
             "LANG": "C.UTF-8", "HISTFILE": "/dev/null", "PATH": "/usr/bin:/bin"},
    )
    text = b""
    expected = ("\nPTY_FIXTURE_UID=" + str(os.getuid())).encode()
    try:
        for item in ({"rows": 23, "cols": 76},
                     {"input": "unset HISTFILE; printf '\\nPTY_FIXTURE_UID=%s\\n' \"$(/usr/bin/id -u)\"; /usr/bin/stty size; exit\r"}):
            child.stdin.write(json.dumps(item).encode() + b"\n")
        child.stdin.flush()
        buffer = b""
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline and select.select([child.stdout], [], [], 1)[0]:
            chunk = os.read(child.stdout.fileno(), 8192)
            if not chunk:
                break
            buffer += chunk
            while b"\n" in buffer:
                line, buffer = buffer.split(b"\n", 1)
                text += base64.b64decode(line).replace(b"\r", b"")
        child.wait(timeout=3)
        assert child.returncode == 0 and expected in text and b"\n23 76\n" in text
        return {"pty": "PASS", "effectiveUid": os.getuid(), "resize": "PASS", "sourceSha256": hashlib.sha256(source.read_bytes()).hexdigest()}
    finally:
        if child.poll() is None:
            child.stdin.close()
            child.terminate()
            child.wait(timeout=3)


def main():
    with tempfile.TemporaryDirectory(prefix="codex-s2-fixture-") as temp:
        directory = Path(temp)
        terminal = terminal_roundtrip(directory)
        try:
            auth = native_auth(Path("/opt/codex-web-monitor"), directory)
        except TimeoutError as error:
            auth = {"deviceCode": "BLOCKED", "reason": "timeout", "waitingFor": str(error)}
        if auth["deviceCode"] != "PASS":
            try:
                with urlopen("https://auth.openai.com/codex/device", timeout=8) as response:
                    auth["verificationPageHttpStatus"] = response.status
            except HTTPError as error:
                auth["verificationPageHttpStatus"] = error.code
            except OSError as error:
                auth["verificationPageFailure"] = type(error).__name__
        print(json.dumps({"terminal": terminal, "auth": auth, "usedRealCredentials": False}))


if __name__ == "__main__":
    main()
