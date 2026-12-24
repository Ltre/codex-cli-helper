#!/bin/bash -p
# Managed by codex-cli-helper: project-services-v1
# root 所有的固定入口；零参数，stdin 一行请求后关闭。不执行项目代码为 root。
set +x
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
unset DBUS_SYSTEM_BUS_ADDRESS SYSTEMD_BUS_ADDRESS SYSTEMD_UNIT_PATH SYSTEMD_PAGER SYSTEMD_EDITOR
umask 077
marker='codex-cli-helper: project-services-v1'
project=/opt/codex-web-monitor
config=/etc/codex-web-monitor
runtime=/run/codex-web-monitor
units=/etc/systemd/system
fail() { printf '%s\n' "$1" >&2; exit 1; }
[[ $# == 0 ]] || fail '不接受命令行参数。'
[[ $(id -u) == 0 ]] || fail '需要受限 sudo/root 入口。'
[[ ! -t 0 ]] || fail '请用 printf 提供请求行并关闭标准输入。'
request= character= count=0
deadline=$((SECONDS + 10))
while :; do
    remaining=$((deadline - SECONDS))
    (( remaining > 0 )) || fail '读取请求超时。'
    IFS= read -r -n 1 -d '' -t "$remaining" character || fail '请求缺少完整行。'
    [[ -n $character ]] || fail '拒绝NUL。'
    [[ $character != $'\n' ]] || break
    (( count < 280 )) || fail '请求过长。'
    request+=$character
    count=$((count + 1))
done
if IFS= read -r -n 1 -d '' -t 2 character; then
    fail '只接受一行请求。'
else
    input_status=$?
    [[ $input_status == 1 ]] || fail '请求行后必须关闭输入。'
fi
[[ ! $request =~ [[:cntrl:]] ]] || fail '拒绝控制字符。'
IFS=' ' read -r operation value extra <<< "$request"
case "$operation" in
    prepare|start|stop|restart|status|logs)
        [[ $request == "$operation" ]] || fail '请求格式错误。'
        ;;
    worker|worker-start|worker-stop|worker-restart)
        [[ $request =~ ^worker(-(start|stop|restart))?\ [1-9][0-9]{3,4}$ ]] || fail 'Worker仅接受普通UID。'
        ;;
    customer-scan|customer-delete)
        [[ $request =~ ^customer-scan\ [1-9][0-9]{3,4}$ || $request =~ ^customer-delete\ [1-9][0-9]{3,4}\ [a-f0-9]{64}$ ]] || fail '客户管理请求无效。'
        ;;
    customer-stop)
        [[ $request =~ ^customer-stop\ [1-9][0-9]{3,4}\ [1-9][0-9]{0,8}:[0-9]{1,16}$ ]] || fail '客户进程请求无效。'
        ;;
    site|certificate|proxy|renew-cert)
        [[ $request =~ ^(site|certificate|proxy|renew-cert)\ [a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$ ]] || fail '域名格式错误。'
        [[ $value != *..* && $value != *.-* && $value != *-.* ]] || fail '域名格式错误。'
        ;;
    *) fail '请求不在项目操作白名单中。' ;;
esac
trusted_dir() {
    [[ -d $1 && ! -L $1 && $(stat -c %u -- "$1") == 0 ]] || fail '系统父目录不可信。'
    [[ $(stat -c %g -- "$1") == ${2:-0} ]] || fail '系统目录组不符合约定。'
    mode=$(stat -c %a -- "$1")
    (( (8#$mode & 0022) == 0 )) || fail '系统父目录可被普通用户改写。'
}
for p in /opt /etc /etc/systemd/system /var/lib /run /home; do trusted_dir "$p"; done
trusted_dir /opt/codex-web-provision
service_lock=/opt/codex-web-provision/.services.lock
[[ ! -L $service_lock ]] || fail '服务锁路径是链接，停止。'
if [[ -e $service_lock ]]; then
    [[ -f $service_lock && $(stat -c '%u:%g:%a:%s' "$service_lock") == 0:0:600:0 ]] || fail '服务锁元数据异常。'
fi
exec 9> "$service_lock"
/usr/bin/flock -n 9 || fail '另一个项目服务操作正在执行，请等待并核对结果。'
[[ -d $project && ! -L $project ]] || fail '项目发布目录不存在或为链接。'
if ! getent passwd codex-web-gateway >/dev/null; then
    [[ $operation == prepare ]] || fail 'Gateway缺失，请先使用prepare。'
    getent group codex-web-gateway >/dev/null && fail 'Gateway同名组冲突，未挪用。'
    gateway_shell=/usr/sbin/nologin
    [[ -x $gateway_shell ]] || gateway_shell=/sbin/nologin
    [[ -x $gateway_shell ]] || fail '缺少nologin。'
    /usr/sbin/useradd -r -U -M -G '' -d /nonexistent -s "$gateway_shell" -c 'Codex CLI Web Monitor Gateway' codex-web-gateway
fi
[[ $(id -u codex-web-gateway) != 0 && $(id -g codex-web-gateway) != 0 ]] || fail 'Gateway身份异常。'
[[ $(id -u codex-web-gateway) != "$(id -u codex-web-deploy)" && $(id -gn codex-web-gateway) == codex-web-gateway ]] || fail 'Gateway与Deploy身份/主组冲突。'
case "$(getent passwd codex-web-gateway | cut -d: -f7)" in
    /usr/sbin/nologin|/sbin/nologin) ;;
    *)
        [[ $operation == prepare ]] || fail 'Gateway需先prepare修正nologin。'
        gateway_shell=/usr/sbin/nologin
        [[ -x $gateway_shell ]] || gateway_shell=/sbin/nologin
        [[ -x $gateway_shell ]] || fail '缺少nologin。'
        /usr/sbin/usermod -s "$gateway_shell" codex-web-gateway
        ;;
esac
[[ $(id -G codex-web-gateway) == "$(id -g codex-web-gateway)" ]] || fail 'Gateway存在额外组。'
assert_no_sudo() {
    local account=$1 policy policy_status
    if policy=$(/usr/bin/sudo -n -l -U "$account" 2>&1); then policy_status=0; else policy_status=$?; fi
    # root列出另一账号的政策时，即使“无授权”也可能返回0；必须读取明确的无授权结论。
    [[ $policy_status == 0 || $policy_status == 1 ]] &&
        printf '%s\n' "$policy" | grep -Eq "^User $account (is not allowed to|may not) run sudo( on .*)?\\.?$" ||
        fail '无法确认该业务账号没有sudo授权；保留现场，不自动删改授权。'
}
assert_no_sudo codex-web-gateway
for socket in /run/docker.sock /var/run/docker.sock; do
    if /usr/sbin/runuser -u codex-web-gateway -- /usr/bin/test -w "$socket"; then fail 'Gateway可写Docker Socket，停止操作。'; fi
done
if [[ $operation == prepare && $(/usr/bin/passwd -S codex-web-gateway | cut -d' ' -f2) != L ]]; then
    /usr/sbin/usermod -L codex-web-gateway
fi
for cmd in install mktemp grep systemctl journalctl runuser openssl cmp; do
    command -v "$cmd" >/dev/null || fail '缺少系统工具；没有自动安装。'
done
temporary= old_proxy= rollback_proxy=no
finish() {
    if [[ $rollback_proxy == yes ]]; then
        if [[ -n $old_proxy ]]; then
            install -T -o root -g root -m 0644 "$old_proxy" /etc/nginx/conf.d/codex-web-monitor.conf
        else
            rm -f -- /etc/nginx/conf.d/codex-web-monitor.conf
        fi
        /usr/sbin/nginx -t >/dev/null 2>&1 && /usr/bin/systemctl reload nginx.service || :
    fi
    [[ -z $temporary ]] || rm -f -- "$temporary"
    [[ -z $old_proxy ]] || rm -f -- "$old_proxy"
}
trap finish EXIT
trap 'exit 1' HUP INT TERM
managed_target() {
    [[ ! -L $1 ]] || fail '管理目标为符号链接，停止。'
    if [[ -e $1 ]]; then
        [[ -f $1 && $(stat -c %u -- "$1") == 0 ]] || fail '管理目标类型/属主不符。'
        mode=$(stat -c %a -- "$1")
        (( (8#$mode & 0022) == 0 )) || fail '管理目标权限不符。'
        grep -Fq -- "$marker" "$1" || fail '同名系统文件不是本项目管理文件，未覆盖。'
    fi
}
write_managed() {
    managed_target "$1"
    temporary=$(mktemp "$units/.codex-web.XXXXXX")
    cat > "$temporary"
    install -T -o root -g root -m 0644 -- "$temporary" "$1"
    rm -f -- "$temporary"
    temporary=
}
root_directory() {
    if [[ -e $1 || -L $1 ]]; then trusted_dir "$1"; else install -d -o root -g root -m "$2" -- "$1"; fi
}
check_artifacts() {
    [[ -x $project/runtime/bin/node && -f $project/dist/server/entry.js ]] || fail '先发布Node运行时和实际构建；未安装空服务。'
}
case "$operation" in
customer-scan|customer-delete|customer-stop)
    customer_helper=/opt/codex-web-provision/manage-customers
    [[ -f $customer_helper && ! -L $customer_helper && $(stat -c '%u:%g:%a' "$customer_helper") == 0:0:700 ]] || fail '客户清理辅助程序未安装或权限异常。'
    grep -Fxq '# Managed by codex-cli-helper: constrained customer cleanup v1' "$customer_helper" || fail '客户清理辅助程序不配套。'
    if [[ $operation == customer-scan ]]; then
        /usr/bin/python3 -I "$customer_helper" scan "$value"
    else
        /usr/bin/python3 -I "$customer_helper" "${operation#customer-}" "$value" "$extra"
    fi
    ;;
prepare)
    check_artifacts
    root_directory "$config" 0755
    root_directory "$config/workers" 0755
    if [[ -e /var/lib/codex-web-monitor || -L /var/lib/codex-web-monitor ]]; then
        [[ -d /var/lib/codex-web-monitor && ! -L /var/lib/codex-web-monitor && $(stat -c %u /var/lib/codex-web-monitor) == "$(id -u codex-web-gateway)" ]] || fail 'Gateway状态目录冲突，未改权。'
    else
        install -d -o codex-web-gateway -g codex-web-gateway -m 0700 /var/lib/codex-web-monitor
    fi
    chmod 0700 /var/lib/codex-web-monitor
    for unit in codex-web-gateway.service codex-web-manager.service codex-web-manager.socket codex-web-worker@.service codex-web-worker@.socket; do managed_target "$units/$unit"; done
    shopt -s nullglob
    for unit_root in /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
        for unit in codex-web-gateway.service codex-web-manager.service codex-web-manager.socket codex-web-worker@.service codex-web-worker@.socket; do
            for f in "$unit_root/$unit.d/"*.conf; do
                fail '存在额外服务/Socket drop-in，先核对，未安装覆盖。'
            done
        done
    done
    if [[ -e $runtime || -L $runtime ]]; then
        trusted_dir "$runtime" "$(id -g codex-web-gateway)"
        [[ $(stat -c %g "$runtime") == "$(id -g codex-web-gateway)" ]] || fail '运行目录组冲突。'
    else
        install -d -o root -g codex-web-gateway -m 0750 "$runtime"
    fi
    chmod 0750 "$runtime"
    root_directory /etc/tmpfiles.d 0755
    write_managed /etc/tmpfiles.d/codex-web-monitor.conf <<'UNIT'
# Managed by codex-cli-helper: project-services-v1
d /run/codex-web-monitor 0750 root codex-web-gateway -
UNIT
    write_managed "$units/codex-web-gateway.service" <<'UNIT'
# Managed by codex-cli-helper: project-services-v1
[Unit]
Description=Codex CLI Web Monitor Gateway
After=network.target codex-web-manager.socket
[Service]
User=codex-web-gateway
Group=codex-web-gateway
WorkingDirectory=/opt/codex-web-monitor
Environment=APP_CONFIG=/etc/codex-web-monitor/gateway.json
ExecStart=/opt/codex-web-monitor/runtime/bin/node /opt/codex-web-monitor/dist/server/entry.js gateway
Restart=on-failure
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
ReadWritePaths=/var/lib/codex-web-monitor
InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock
[Install]
WantedBy=multi-user.target
UNIT
    write_managed "$units/codex-web-manager.socket" <<'UNIT'
# Managed by codex-cli-helper: project-services-v1
[Unit]
Description=Codex Web restricted management socket
Requires=systemd-tmpfiles-setup.service
After=systemd-tmpfiles-setup.service
[Socket]
ListenStream=/run/codex-web-monitor/manager.sock
SocketUser=codex-web-deploy
SocketGroup=codex-web-gateway
SocketMode=0660
RemoveOnStop=yes
[Install]
WantedBy=sockets.target
UNIT
    write_managed "$units/codex-web-manager.service" <<'UNIT'
# Managed by codex-cli-helper: project-services-v1
[Unit]
Description=Codex Web restricted management process
Requires=codex-web-manager.socket
[Service]
User=codex-web-deploy
WorkingDirectory=/opt/codex-web-monitor
ExecStart=/opt/codex-web-monitor/runtime/bin/node /opt/codex-web-monitor/dist/server/entry.js manager
Restart=on-failure
UMask=0077
PrivateTmp=yes
# sudo辅助程序必须可正常提权和维护系统账号，不能照搬Gateway的只读/etc沙箱。
NoNewPrivileges=no
UNIT
    write_managed "$units/codex-web-worker@.socket" <<'UNIT'
# Managed by codex-cli-helper: project-services-v1
[Unit]
Description=Codex Web Worker socket UID %i
Requires=systemd-tmpfiles-setup.service
After=systemd-tmpfiles-setup.service
[Socket]
ListenStream=/run/codex-web-monitor/worker-%i.sock
SocketUser=%i
SocketGroup=codex-web-gateway
SocketMode=0660
RemoveOnStop=yes
[Install]
WantedBy=sockets.target
UNIT
    write_managed "$units/codex-web-worker@.service" <<'UNIT'
# Managed by codex-cli-helper: project-services-v1
[Unit]
Description=Codex Web Worker UID %i (customer-home v2)
Requires=codex-web-worker@%i.socket
[Service]
User=%i
WorkingDirectory=/opt/codex-web-monitor
Environment=APP_CONFIG=/etc/codex-web-monitor/workers/%i.json
ExecStart=/opt/codex-web-monitor/runtime/bin/node /opt/codex-web-monitor/dist/server/entry.js worker
Restart=on-failure
UMask=0077
NoNewPrivileges=yes
CapabilityBoundingSet=
ProtectSystem=strict
# Set mount options explicitly. Some systemd versions mount ProtectHome=tmpfs with default 1777.
TemporaryFileSystem=/home:ro,mode=0755 /root:ro,mode=0700 /run/user:ro,mode=0755
PrivateTmp=yes
InaccessiblePaths=-/run/docker.sock -/var/run/docker.sock
UNIT
    if [[ ! -e $config/gateway.json ]]; then
        write_managed "$config/gateway.json" <<'JSON'
{
  "managedBy": "codex-cli-helper: project-services-v1",
  "host": "127.0.0.1", "port": 3210, "adminPort": 3211,
  "clientWebPort": 13577, "adminWebPort": 24688,
  "stateDir": "/var/lib/codex-web-monitor",
  "workerRegistry": "/etc/codex-web-monitor/workers",
  "managerSocket": "/run/codex-web-monitor/manager.sock"
}
JSON
    else
        managed_target "$config/gateway.json"
    fi
    # 单人后台仅TOTP；不再生成或读取旧初始化令牌，已有文件原样保留。
    /usr/bin/systemctl daemon-reload
    [[ $(/usr/bin/systemctl show -p User --value codex-web-gateway.service) == codex-web-gateway ]] || fail 'Gateway有效身份不符，未启动。'
    [[ $(/usr/bin/systemctl show -p User --value codex-web-manager.service) == codex-web-deploy ]] || fail '管理进程有效身份不符，未启动。'
    /usr/bin/systemctl enable codex-web-gateway.service codex-web-manager.socket
    /usr/bin/systemctl start codex-web-manager.socket
    echo '项目服务定义/受保护配置和管理Socket已准备；业务Gateway由Deploy明确启动。'
    ;;
worker-start|worker-stop|worker-restart)
    worker_uid=$value
    (( worker_uid >= 1000 && worker_uid < 65534 )) || fail 'Worker UID超出普通账号范围。'
    record=$(getent passwd "$worker_uid") || fail '客户Linux账号不存在。'
    IFS=: read -r name ignored actual_uid actual_gid gecos customer_home shell <<< "$record"
    [[ $name =~ ^codex-user-[a-z][a-z0-9-]{0,20}$ && $gecos == 'Codex Web customer' &&
       $actual_uid == "$worker_uid" && $actual_gid != 0 && $customer_home == "/home/$name" ]] || fail '目标不是受管客户。'
    trusted_dir "$config"
    trusted_dir "$config/workers"
    record="$config/workers/$worker_uid.json"
    managed_target "$record"
    [[ -f $record ]] && grep -Fxq "  \"uid\": $worker_uid," "$record" &&
        grep -Fxq "  \"homeDir\": \"$customer_home\"," "$record" || fail 'Worker 登记与客户身份不符。'
    service="codex-web-worker@$worker_uid.service"
    socket="codex-web-worker@$worker_uid.socket"
    [[ $(/usr/bin/systemctl show -p User --value "$service") == "$worker_uid" &&
       $(/usr/bin/systemctl show -p FragmentPath --value "$service") == "$units/codex-web-worker@.service" &&
       $(/usr/bin/systemctl show -p FragmentPath --value "$socket") == "$units/codex-web-worker@.socket" ]] ||
       fail 'Worker 生效身份或服务单元不符。'
    if [[ $operation != worker-stop ]]; then check_artifacts; fi
    if [[ $operation == worker-stop || $operation == worker-restart ]]; then
        /usr/bin/systemctl stop "$socket" "$service"
    fi
    if [[ $operation != worker-stop ]]; then
        /usr/bin/systemctl start "$socket" "$service"
    fi
    ;;
worker)
    check_artifacts
    worker_uid=$value
    (( worker_uid >= 1000 && worker_uid < 65534 )) || fail 'Worker UID超出普通账号范围。'
    [[ $worker_uid != "$(id -u codex-web-deploy)" ]] || fail '不能把Deploy注册为客户Worker。'
    record=$(getent passwd "$worker_uid") || fail '客户Linux账号不存在。'
    IFS=: read -r name ignored actual_uid actual_gid gecos customer_home shell <<< "$record"
    [[ $shell == /bin/bash ]] || fail '客户Shell须为/bin/bash。'
    [[ $name =~ ^[a-z_][a-z0-9_-]{0,31}$ && $actual_uid == "$worker_uid" && $actual_gid != 0 ]] || fail '客户身份不符合约束。'
    [[ $customer_home == "/home/$name" && -d $customer_home && ! -L $customer_home ]] || fail '客户HOME不符合约束。'
    [[ $(stat -c %u "$customer_home") == "$worker_uid" ]] || fail '客户HOME属主不符。'
    [[ $(stat -c %a "$customer_home") == 700 ]] || fail '客户HOME须为0700，未自动改整个HOME权限。'
    [[ $(id -G "$name") == "$actual_gid" ]] || fail '客户存在额外组，停止准备。'
    [[ $(id -gn "$name") == "$name" ]] || fail '客户主组不是私有组。'
    assert_no_sudo "$name"
    for socket in /run/docker.sock /var/run/docker.sock; do
        if /usr/sbin/runuser -u "$name" -- /usr/bin/test -w "$socket"; then fail '客户可写Docker Socket，停止注册。'; fi
    done
    # 实例不能用其他既有单元覆盖本工具的非root模板。
    for unit_root in /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
        for suffix in service socket; do
            [[ ! -e $unit_root/codex-web-worker@$worker_uid.$suffix && ! -L $unit_root/codex-web-worker@$worker_uid.$suffix ]] || fail '存在具体Worker实例单元，先核对冲突。'
        done
        shopt -s nullglob
        for f in "$unit_root"/codex-web-worker@"$worker_uid".service.d/*.conf "$unit_root"/codex-web-worker@"$worker_uid".socket.d/*.conf; do
            [[ $f == "$units/codex-web-worker@$worker_uid.service.d/paths.conf" ]] || fail '存在额外Worker实例drop-in，先核对。'
            managed_target "$f"
        done
    done
    # 只以客户自己的UID创建/改业务目录；root不得对不可信HOME递归改权。
    for directory in "$customer_home/.codex" "$customer_home/.codex/sessions" "$customer_home/mydir" "$customer_home/mydir/codex" "$customer_home/mydir/codex/upload" "$customer_home/mydir/codex/trash" "$customer_home/mydir/codex/desktop" "$customer_home/.local" "$customer_home/.local/state" "$customer_home/.local/state/codex-web-monitor"; do
        [[ ! -L $directory ]] || fail '客户目录存在符号链接。'
        if [[ -e $directory ]]; then
            [[ -d $directory && $(stat -c %u "$directory") == "$worker_uid" ]] || fail '客户目录冲突。'
        else
            /usr/sbin/runuser -u "$name" -- /bin/mkdir -m 0700 -- "$directory"
        fi
    done
    for directory in "$customer_home/mydir/codex/upload" "$customer_home/mydir/codex/trash" "$customer_home/.local/state/codex-web-monitor"; do
        /usr/sbin/runuser -u "$name" -- /bin/chmod 0700 -- "$directory"
    done
    trusted_dir "$config"; trusted_dir "$config/workers"
    write_managed "$config/workers/$worker_uid.json" <<JSON
{
  "managedBy": "$marker",
  "uid": $worker_uid,
  "socket": "$runtime/worker-$worker_uid.sock",
  "homeDir": "$customer_home",
  "sessionsDir": "$customer_home/.codex/sessions",
  "uploadDir": "$customer_home/mydir/codex/upload",
  "trashDir": "$customer_home/mydir/codex/trash",
  "desktopDir": "$customer_home/mydir/codex/desktop",
  "stateDir": "$customer_home/.local/state/codex-web-monitor"
}
JSON
    root_directory "$units/codex-web-worker@$worker_uid.service.d" 0755
    write_managed "$units/codex-web-worker@$worker_uid.service.d/paths.conf" <<UNIT
# Managed by codex-cli-helper: project-services-v1
[Service]
# Ordinary customer UID owns its HOME; the service's empty /home tmpfs masks other HOMEs.
# One HOME bind keeps upload/trash on the same mount and permits native CLI auth/skills.
BindPaths=$customer_home
NoExecPaths=$customer_home/mydir/codex/desktop
ReadWritePaths=$customer_home
Environment=HOME=$customer_home CODEX_HOME=$customer_home/.codex
UNIT
    /usr/bin/systemctl daemon-reload
    [[ $(/usr/bin/systemctl show -p User --value "codex-web-worker@$worker_uid.service") == "$worker_uid" ]] || fail 'Worker有效运行身份不符，未启动。'
    shell_provision=/usr/local/lib/codexch-customer-shell/provision
    if [[ -e $shell_provision || -L $shell_provision ]]; then
        trusted_dir /usr/local/lib/codexch-customer-shell
        [[ -f $shell_provision && ! -L $shell_provision && $(stat -c '%u:%g:%a' "$shell_provision") == 0:0:755 ]] ||
            fail '独立运维授权程序不可信。'
        # 和历史补录使用同一身份判定。手工 Worker 保持业务可用，不获运维授权。
        "$shell_provision" refresh "$worker_uid"
    fi
    /usr/bin/systemctl enable --now "codex-web-worker@$worker_uid.socket"
    printf 'Worker UID %s 配置与Socket已准备；就绪仍需应用健康检查。\n' "$worker_uid"
    ;;
start|stop|restart)
    [[ $operation == stop ]] || check_artifacts
    for unit in codex-web-gateway.service codex-web-manager.service codex-web-manager.socket codex-web-worker@.service codex-web-worker@.socket; do
        [[ -f $units/$unit ]] || fail '服务尚未prepare，未控制未知单元。'
        managed_target "$units/$unit"
    done
    if [[ $operation == stop ]]; then
        /usr/bin/systemctl stop codex-web-gateway.service codex-web-manager.socket codex-web-manager.service
    else
        /usr/bin/systemctl start codex-web-manager.socket
        /usr/bin/systemctl "$operation" codex-web-gateway.service
        [[ $operation != restart ]] || /usr/bin/systemctl try-restart codex-web-manager.service
    fi
    shopt -s nullglob
    for f in "$config"/workers/[1-9]*.json; do
        uid_name=$(basename "$f" .json)
        [[ $uid_name =~ ^[1-9][0-9]{3,4}$ ]] || fail 'Worker登记文件名异常。'
        (( uid_name >= 1000 && uid_name < 65534 )) || fail 'Worker登记UID异常。'
        managed_target "$f"
        if [[ $operation == stop ]]; then
            /usr/bin/systemctl stop "codex-web-worker@$uid_name.socket" "codex-web-worker@$uid_name.service"
        else
            /usr/bin/systemctl start "codex-web-worker@$uid_name.socket"
            [[ $operation != restart ]] || /usr/bin/systemctl try-restart "codex-web-worker@$uid_name.service"
        fi
    done
    ;;
status)
    /usr/bin/systemctl --no-pager --plain list-units --all 'codex-web-gateway.service' 'codex-web-manager.service' 'codex-web-manager.socket' 'codex-web-worker@*.service' 'codex-web-worker@*.socket'
    ;;
logs)
    /usr/bin/journalctl --no-pager -n 100 -o short-iso -u codex-web-gateway.service -u codex-web-manager.service -u 'codex-web-worker@*.service'
    ;;
site|certificate|proxy|renew-cert)
    domain=$value
    ipv6_http= ipv6_https= ipv6_admin=
    if [[ -r /proc/sys/net/ipv6/conf/all/disable_ipv6 && $(cat /proc/sys/net/ipv6/conf/all/disable_ipv6) == 0 ]]; then
        ipv6_http='listen [::]:80;'
        ipv6_https='listen [::]:13577 ssl;'
        ipv6_admin='listen [::]:24688 ssl;'
    fi
    trusted_dir "$config"
    if [[ $operation == site ]]; then
        if [[ -e $config/site-host || -L $config/site-host ]]; then
            [[ -f $config/site-host && ! -L $config/site-host && $(stat -c %u "$config/site-host") == 0 ]] || fail '项目域名文件异常。'
            mode=$(stat -c %a "$config/site-host")
            (( (8#$mode & 0022) == 0 )) || fail '项目域名文件权限异常。'
            [[ $(cat "$config/site-host") == "$domain" ]] || fail '项目已绑定其他域名，不自动接管新站点。'
        else
            for directory in /etc/nginx/conf.d /etc/nginx/sites-enabled; do
                if [[ -d $directory ]]; then
                    trusted_dir "$directory"
                    if grep -RFq -- "$domain" "$directory"; then
                        fail '域名已在其他Nginx配置中出现，先核对归属。'
                    else
                        grep_status=$?
                        [[ $grep_status == 1 ]] || fail '无法完整核对站点域名归属，停止绑定。'
                    fi
                fi
            done
            temporary=$(mktemp "$config/.site-host.XXXXXX")
            printf '%s\n' "$domain" > "$temporary"
            install -T -o root -g root -m 0644 "$temporary" "$config/site-host"
            rm -f -- "$temporary"; temporary=
        fi
        echo '本项目域名已绑定；未修改其他站点或申请证书。'
        exit
    fi
    # 首次绑定后root文件锁定项目域名，不允许借此管理其他站点。
    [[ -f $config/site-host && ! -L $config/site-host && $(stat -c %u "$config/site-host") == 0 ]] || fail '管理员尚未指定项目site-host，未改代理。'
    mode=$(stat -c %a "$config/site-host")
    (( (8#$mode & 0022) == 0 )) || fail '项目域名许可文件可被普通用户改写。'
    [[ $(cat "$config/site-host") == "$domain" ]] || fail '不是root指定的项目域名。'
    if [[ $operation == certificate ]]; then
        [[ -x /usr/bin/certbot && -d /etc/letsencrypt/accounts ]] || fail '需要已有certbot/ACME账号；未代用户注册账号或同意服务条款。'
        [[ ! -e /etc/letsencrypt/live/$domain/fullchain.pem ]] || fail '证书已存在，请用renew-cert或proxy。'
        trusted_dir /etc/nginx/conf.d
        root_directory /var/lib/codex-web-monitor-acme 0755
        [[ ! -e /etc/nginx/conf.d/codex-web-monitor.conf && ! -L /etc/nginx/conf.d/codex-web-monitor.conf ]] || fail '初次签发前已存在项目站点配置，先核对，不覆盖。'
        temporary=$(mktemp /etc/nginx/conf.d/.codex-web.XXXXXX)
        cat > "$temporary" <<NGINX
# Managed by codex-cli-helper: project-services-v1
server {
    listen 80;
    $ipv6_http
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ {
        root /var/lib/codex-web-monitor-acme;
        try_files \$uri =404;
    }
    location / { return 404; }
}
NGINX
        rollback_proxy=yes
        install -T -o root -g root -m 0644 "$temporary" /etc/nginx/conf.d/codex-web-monitor.conf
        rm -f -- "$temporary"; temporary=
        /usr/sbin/nginx -t
        /usr/bin/systemctl reload nginx.service
        /usr/bin/certbot certonly --webroot --webroot-path /var/lib/codex-web-monitor-acme --cert-name "$domain" -d "$domain" --non-interactive
        rollback_proxy=no
        echo '项目证书已签发；用proxy请求安装HTTPS片段。'
        exit
    fi
    if [[ $operation == renew-cert ]]; then
        [[ -x /usr/bin/certbot ]] || fail '没有现成certbot，未安装。'
        /usr/bin/certbot renew --cert-name "$domain" --non-interactive
        /usr/sbin/nginx -t && /usr/bin/systemctl reload nginx.service
        exit
    fi
    trusted_dir /etc/nginx/conf.d
    [[ -x /usr/sbin/nginx ]] || fail '没有现成Nginx，未安装。'
    [[ -f /etc/letsencrypt/live/$domain/fullchain.pem && -f /etc/letsencrypt/live/$domain/privkey.pem ]] || fail '项目域名证书尚未准备，未改代理。'
    managed_target /etc/nginx/conf.d/codex-web-monitor.conf
    temporary=$(mktemp /etc/nginx/conf.d/.codex-web.XXXXXX)
    cat > "$temporary" <<NGINX
# Managed by codex-cli-helper: project-services-v1
map \$http_upgrade \$codexch_legacy_connection_upgrade {
    default upgrade;
    '' '';
}
server {
    listen 80;
    $ipv6_http
    server_name $domain;
    location ^~ /.well-known/acme-challenge/ {
        root /var/lib/codex-web-monitor-acme;
        try_files \$uri =404;
    }
    location / { return 301 https://$domain:13577\$request_uri; }
}
server {
    listen 13577 ssl;
    $ipv6_https
    server_name $domain;
    ssl_certificate /etc/letsencrypt/live/$domain/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$domain/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;
    client_max_body_size 250m;
    proxy_http_version 1.1;
    proxy_set_header Host \$host:13577;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$codexch_legacy_connection_upgrade;
    proxy_connect_timeout 10s;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    gzip off;
    location ^~ /assets/ {
        gzip on;
        gzip_vary on;
        gzip_proxied any;
        gzip_types text/css text/javascript application/javascript;
        proxy_pass http://127.0.0.1:3210;
    }
    location / {
        proxy_pass http://127.0.0.1:3210;
    }
}
server {
    listen 24688 ssl;
    $ipv6_admin
    server_name $domain;
    ssl_certificate /etc/letsencrypt/live/$domain/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/$domain/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;
    client_max_body_size 250m;
    proxy_http_version 1.1;
    proxy_set_header Host \$host:24688;
    proxy_set_header X-Forwarded-Proto https;
    proxy_set_header X-Forwarded-For \$remote_addr;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header Upgrade \$http_upgrade;
    proxy_set_header Connection \$codexch_legacy_connection_upgrade;
    proxy_connect_timeout 10s;
    proxy_read_timeout 3600s;
    proxy_send_timeout 3600s;
    gzip off;
    location ^~ /assets/ {
        gzip on;
        gzip_vary on;
        gzip_proxied any;
        gzip_types text/css text/javascript application/javascript;
        proxy_pass http://127.0.0.1:3211;
    }
    location / {
        proxy_pass http://127.0.0.1:3211;
    }
}
NGINX
    # 先保留旧片段，仅替换固定项目文件；校验失败立即恢复原片段。
    if [[ -e /etc/nginx/conf.d/codex-web-monitor.conf ]]; then
        old_proxy=$(mktemp /etc/nginx/conf.d/.codex-web-old.XXXXXX)
        /bin/cp -- /etc/nginx/conf.d/codex-web-monitor.conf "$old_proxy"
    fi
    rollback_proxy=yes
    install -T -o root -g root -m 0644 "$temporary" /etc/nginx/conf.d/codex-web-monitor.conf
    rm -f -- "$temporary"; temporary=
    if ! /usr/sbin/nginx -t; then
        fail 'Nginx校验失败，退出时恢复项目片段，未重载。'
    fi
    /usr/bin/systemctl reload nginx.service
    rollback_proxy=no
    ;;
esac
