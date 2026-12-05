"""Credential-location probe with public dummy API keys, never real user credentials.

Runs only `login --with-api-key`, `login status`, and `logout` against private
temporary CODEX_HOME directories. No model request or browser/OAuth login.
"""
import argparse
import concurrent.futures
import json
import os
import pathlib
import shutil
import subprocess
import tempfile

parser = argparse.ArgumentParser()
parser.add_argument('--codex', default=shutil.which('codex'))
args = parser.parse_args()
if not args.codex:
    print(json.dumps({'result': 'NOT_RUN', 'reason': 'No Codex CLI executable available'}))
    raise SystemExit(0)

with tempfile.TemporaryDirectory(prefix='codex-homes-probe-') as temporary:
    base = pathlib.Path(temporary)
    homes = [base / name for name in ['account-a', 'account-b']]
    keys = ['sk-test-fixture-account-A-not-a-real-key', 'sk-test-fixture-account-B-not-a-real-key']
    for home in homes:
        home.mkdir(mode=0o700)
        (home / 'config.toml').write_text('cli_auth_credentials_store = "file"\ncheck_for_update_on_startup = false\n', encoding='utf-8')

    def run(index, command, value=None):
        environment = os.environ.copy()
        for key in ['OPENAI_API_KEY', 'CODEX_API_KEY', 'CODEX_HOME', 'CODEX_SQLITE_HOME']:
            environment.pop(key, None)
        environment['CODEX_HOME'] = str(homes[index])
        environment['CODEX_SQLITE_HOME'] = str(homes[index] / 'sqlite')
        return subprocess.run([args.codex] + command, input=value, text=True, capture_output=True, env=environment, cwd=base, timeout=30)

    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda index: run(index, ['login', '--with-api-key'], keys[index] + '\n'), [0, 1]))
    if any(result.returncode for result in results):
        print(json.dumps({'result': 'NOT_RUN', 'reason': 'CLI rejected fixture login or local policy; no real credentials read', 'exitCodes': [result.returncode for result in results]}))
        raise SystemExit(0)
    contents = [(home / 'auth.json').read_text(encoding='utf-8') for home in homes]
    assert keys[0] in contents[0] and keys[1] not in contents[0]
    assert keys[1] in contents[1] and keys[0] not in contents[1]
    assert all(run(index, ['login', 'status']).returncode == 0 for index in [0, 1])
    assert run(0, ['logout']).returncode == 0
    assert run(0, ['login', 'status']).returncode != 0
    assert run(1, ['login', 'status']).returncode == 0
    assert (homes[1] / 'auth.json').read_text(encoding='utf-8') == contents[1]
    version = subprocess.run([args.codex, '--version'], capture_output=True, text=True, env={**os.environ, 'CODEX_HOME': str(homes[1])}, timeout=10).stdout.strip()
    print(json.dumps({'result': 'PASS', 'version': version, 'platform': os.name, 'parallelFixtureLogins': True, 'authFilesSeparated': True, 'logoutARespectsB': True, 'credentialStore': 'file', 'limitations': ['Dummy API keys only; not two real ChatGPT accounts', 'No model calls, token refresh, real sessions, or project writes exercised', 'Same UID is not an access-control boundary']}))
