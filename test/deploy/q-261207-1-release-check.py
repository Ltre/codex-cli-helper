from datetime import datetime
from hashlib import sha256
from json import dumps, load
from pathlib import Path
from re import search
from subprocess import check_output
from sys import argv
from urllib.error import HTTPError
from urllib.request import urlopen
from zoneinfo import ZoneInfo

# Run from the workspace root on the test VPS after a local release.
release = argv[1]
project = Path('/opt/codex-web-monitor')
entry = Path('dist/web/index.html').read_text()
asset = search(r'src="/(assets/[^"]+\.js)"', entry)[1]
paths = ['dist/server/entry.js', 'dist/web/index.html', 'dist/web/' + asset]
digests = {path: sha256(Path(path).read_bytes()).hexdigest() for path in paths}
assert all(sha256((project / path).read_bytes()).hexdigest() == digest for path, digest in digests.items())

health = {}
for port, surface in [(3210, 'client'), (3211, 'admin')]:
    with urlopen(f'http://127.0.0.1:{port}/api/bootstrap', timeout=5) as response:
        assert response.status == 200 and load(response)['surface'] == surface
        health[surface] = response.status
with urlopen('http://127.0.0.1:3210/' + asset, timeout=5) as response:
    assert response.status == 200 and sha256(response.read()).hexdigest() == digests['dist/web/' + asset]

rejections = {}
for route in ['/api/sessions/' + '0' * 64 + '/events',
              '/api/sessions/' + '0' * 64 + '/log',
              '/api/files/download?path=111%2Fexample.png']:
    try:
        with urlopen('http://127.0.0.1:3210' + route, timeout=5):
            raise AssertionError('Expected unauthenticated route to reject')
    except HTTPError as error:
        assert error.code == 401
        rejections[route] = error.code

status = check_output(['systemctl', 'show', 'codex-web-gateway', '-p', 'User,ActiveState,MainPID'], text=True)
service = dict(line.split('=', 1) for line in status.splitlines())
assert service['ActiveState'] == 'active' and service['User'] == 'codex-web-gateway' and int(service['MainPID']) > 0
sockets = check_output(['systemctl', 'list-units', 'codex-web-worker@*.socket', '--plain', '--no-legend'], text=True)
worker_sockets = sum(line.split()[2] == 'active' for line in sockets.splitlines())
assert worker_sockets == 6
print(dumps({
    'checkedAt': datetime.now(ZoneInfo('Asia/Singapore')).isoformat(timespec='seconds'),
    'release': release, 'gateway': service, 'workerActiveSockets': worker_sockets,
    'health': health, 'unauthenticated': rejections, 'sha256': digests,
}, ensure_ascii=False, indent=2))
