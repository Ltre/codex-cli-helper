#!/bin/bash
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
umask 022
fail() { echo "$*" >&2; exit 1; }
[[ $(id -u) == 0 ]] || fail '请以管理员身份运行。'
check=0
case $#:${1:-} in
    0:) ;;
    1:--check) check=1 ;;
    *) fail '仅支持 --check 或无参数安装。' ;;
esac
source_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
runtime=/usr/local/lib/codexch-customer-shell
registry=/etc/codexch-customer-shelld
units=/etc/systemd/system
trusted_dir() {
    [[ -d $1 && ! -L $1 && $(stat -c %u "$1") == 0 && $((8#$(stat -c %a "$1") & 022)) == 0 ]] ||
        fail "目录须由 root 管理且组及其他用户不可写：$1"
}
parent=$source_dir
while :; do
    trusted_dir "$parent"
    [[ $parent == / ]] && break
    parent=$(dirname -- "$parent")
done
for file in "$0" "$source_dir/customer-shell.py" "$source_dir/provision.py"; do
    [[ -f $file && ! -L $file && $(stat -c %u "$file") == 0 && $((8#$(stat -c %a "$file") & 022)) == 0 ]] ||
        fail "运维 Shell 源文件须为 root 所有且组及其他用户不可写：$file"
done
python=$(readlink -f /usr/bin/python3) || fail '找不到系统 Python。'
[[ $python =~ ^/usr/bin/python3(\.[0-9]+)?$ && -x $python ]] || fail '系统 Python 路径异常。'
"$python" -I -c '
import os, pathlib, socket, sys
if sys.version_info < (3, 9) or not hasattr(socket, "SO_PEERCRED") or not hasattr(os, "set_blocking"):
    sys.exit("独立运维 Shell 需要 Python 3.9+ 及 Linux 本地 Socket 支持。")
for path in map(pathlib.Path, sys.argv[1:]):
    compile(path.read_bytes(), str(path), "exec")
print("System Python", sys.version.split()[0])
' "$source_dir/customer-shell.py" "$source_dir/provision.py"
[[ -x /usr/bin/systemctl && -x /usr/bin/systemd-tmpfiles ]] || fail '缺少 systemd 工具。'
for dir in /etc "$units" /usr /usr/local /usr/local/bin /usr/local/lib /etc/tmpfiles.d; do
    trusted_dir "$dir"
done
if (( check )); then
    /usr/bin/systemctl show --property=Version --value >/dev/null || fail 'systemd 管理器不可用。'
    exit 0
fi
id codex-web-deploy >/dev/null
for dir in "$runtime" "$registry"; do
    [[ ! -e $dir && ! -L $dir ]] && install -d -m 0755 -o root -g root "$dir"
    trusted_dir "$dir"
done
marker='# Managed by codex-cli-helper: customer-shell-v1'
publish() {
    local target=$1 mode=$2 stage
    if [[ -e $target || -L $target ]]; then
        [[ -f $target && ! -L $target && $(stat -c %u "$target") == 0 && $((8#$(stat -c %a "$target") & 022)) == 0 ]]
        grep -Fxq "$marker" "$target" || { echo "已有外部文件 $target，停止。" >&2; return 1; }
    fi
    stage=$(mktemp "$(dirname -- "$target")/.codexch-shell.XXXXXX")
    cat > "$stage"
    chown root:root "$stage"; chmod "$mode" "$stage"
    mv -T -- "$stage" "$target"
}
for target in /usr/local/bin/codexch-customer-shell "$runtime/codexch-customer-shelld"; do
    { printf '#!%s -I\n%s\n' "$python" "$marker"; cat "$source_dir/customer-shell.py"; } | publish "$target" 0755
done
{ printf '#!%s -I\n%s\n' "$python" "$marker"; cat "$source_dir/provision.py"; } | publish "$runtime/provision" 0755
printf '%s\nd /run/codexch-customer-shelld 0755 root root -\n' "$marker" | publish /etc/tmpfiles.d/codexch-customer-shelld.conf 0644
publish "$units/codexch-customer-shelld@.socket" 0644 <<UNIT
$marker
[Unit]
Description=CodexCH customer maintenance socket (%i)
After=systemd-tmpfiles-setup.service
Requires=systemd-tmpfiles-setup.service

[Socket]
ListenStream=/run/codexch-customer-shelld/%i.sock
SocketUser=codex-web-deploy
SocketMode=0600
Accept=no
RemoveOnStop=yes
Backlog=8

[Install]
WantedBy=sockets.target
UNIT
publish "$units/codexch-customer-shelld@.service" 0644 <<UNIT
$marker
[Unit]
Description=CodexCH customer maintenance (%i)

[Service]
User=%i
Group=%i
ExecStart=$python -I $runtime/codexch-customer-shelld %i
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
PrivateTmp=yes
TemporaryFileSystem=/home:ro,mode=0755 /root:ro,mode=0700
BindPaths=/home/%i
ReadWritePaths=/home/%i
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
KillMode=control-group
TasksMax=64
TimeoutStopSec=5s
UNIT
/usr/bin/systemd-tmpfiles --create /etc/tmpfiles.d/codexch-customer-shelld.conf
/usr/bin/systemctl daemon-reload
if [[ -d /etc/codex-web-monitor/workers ]]; then "$runtime/provision" sync; fi
"$runtime/provision" verify
