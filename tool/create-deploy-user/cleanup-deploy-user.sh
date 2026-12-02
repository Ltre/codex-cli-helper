#!/bin/sh
# 仅清理Deploy身份及其管理入口；默认预览，--apply才实际执行。
# 仅用于应用尚未安装的准备阶段；HOME/发布目录原子归档，不递归删除。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
if [ "$#" -eq 0 ]; then
    action=preview
elif [ "$#" -eq 1 ] && [ "$1" = --apply ]; then
    action=apply
else
    echo '只支持无参数预览，或 --apply 执行。' >&2
    exit 1
fi
deploy_user=codex-web-deploy
deploy_home=/home/codex-web-deploy
backup_dir=/home/.codex-web-deploy-backups
project_dir=/opt/codex-web-monitor
project_backup_dir=/opt/.codex-web-deploy-backups
helper_dir=/opt/codex-web-provision
created_backup=no
created_project_backup=no
trap 'if [ "$created_backup" = yes ]; then rmdir -- "$backup_dir" 2>/dev/null || :; fi; if [ "$created_project_backup" = yes ]; then rmdir -- "$project_backup_dir" 2>/dev/null || :; fi' 0
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
printf '%s\n' '范围：停止/移除本工具的Deploy管理进程和Socket，撤销本工具sudo，删除Deploy账号/空组，移除两个受管辅助程序。'
printf '%s\n' 'HOME保留到 /home/.codex-web-deploy-backups/ 的root私有备份；不递归删除。'
printf '%s\n' '发布目录也原子归档到 /opt/.codex-web-deploy-backups/，避免删号后旧UID被复用而接管代码。'
printf '%s\n' '仅限应用服务尚未安装的准备阶段；保留Gateway账号、全局数据库和全部客户目录/CLI。'
if [ "$action" = preview ]; then
    echo '这是预览，无修改。由root运行 sh cleanup-deploy-user.sh --apply 才执行。'
    exit 0
fi
[ "$(id -u)" = 0 ] || { echo '执行清理需要管理员/root。' >&2; exit 1; }
fail() { printf '%s\n' "$1" >&2; exit 1; }
for cmd in stat getent pgrep userdel groupdel systemctl mv date grep; do
    command -v "$cmd" >/dev/null || fail '缺少系统工具，未清理。'
done
for p in /home /etc /etc/sudoers.d /etc/systemd/system /opt; do
    [ -d "$p" ] && [ ! -L "$p" ] && [ "$(stat -c %u "$p")" = 0 ] || fail '系统父目录异常，未清理。'
    mode=$(stat -c %a "$p")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '系统父目录可被普通用户改写，未清理。'
done
# 已安装的业务系统不属于本次“账号准备残留”清理范围，避免误停/破坏客户系统。
[ "$(/usr/bin/systemctl show -p LoadState --value codex-web-gateway.service)" = not-found ] || fail '应用Gateway服务已安装，拒绝准备阶段清理；补权请直接原地升级。'
[ ! -e /etc/systemd/system/codex-web-worker@.service ] && [ ! -L /etc/systemd/system/codex-web-worker@.service ] || fail 'Worker模板已安装，拒绝准备阶段清理。'
worker_units=$(/usr/bin/systemctl --no-pager --no-legend list-units --all 'codex-web-worker@*') || fail '无法核对Worker运行状态。'
[ -z "$worker_units" ] || fail '已有Worker单元，拒绝准备阶段清理。'
# 在停止进程/归档前核对完整授权，避免发现未知政策时HOME已被移动。
sudo_file=/etc/sudoers.d/codex-web-deploy
service_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service'
previous_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'
sudo_rule='codex-web-deploy ALL=(root) NOPASSWD: NOSETENV: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: /opt/codex-web-provision/create-user "", /opt/codex-web-provision/manage-services ""'
[ ! -L "$sudo_file" ] || fail 'sudoers目标为链接，未清理。'
if [ -e "$sudo_file" ]; then
    [ -f "$sudo_file" ] && [ "$(stat -c '%u:%g:%a' "$sudo_file")" = 0:0:440 ] || fail 'sudoers元数据异常，未清理。'
    current_rule=$(cat "$sudo_file")
    [ "$current_rule" = "$sudo_rule" ] || [ "$current_rule" = "$previous_rule" ] || [ "$current_rule" = "$service_rule" ] || fail '未知sudo政策，未清理。'
fi
[ ! -L "$helper_dir" ] || fail '辅助目录是链接，未清理。'
if [ -e "$helper_dir" ]; then
    [ -d "$helper_dir" ] && [ "$(stat -c %u "$helper_dir")" = 0 ] || fail '辅助目录属主/类型异常。'
    mode=$(stat -c %a "$helper_dir")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '辅助目录可被普通用户改写。'
fi
service_lock=$helper_dir/.services.lock
[ ! -L "$service_lock" ] || fail '服务锁路径为链接，未清理。'
if [ -e "$service_lock" ]; then
    [ -f "$service_lock" ] && [ "$(stat -c '%u:%g:%a:%s' "$service_lock")" = 0:0:600:0 ] || fail '服务锁元数据异常，未清理。'
    [ -x /usr/bin/flock ] || fail '缺少flock，未清理。'
    exec 9> "$service_lock"
    /usr/bin/flock -n 9 || fail '项目服务操作仍在执行，未清理。'
fi
[ -f "$script_dir/delete-deploy-user.sh" ] && [ ! -L "$script_dir/delete-deploy-user.sh" ] || fail '缺少同目录删除脚本。'
for f in "$helper_dir/create-user" "$helper_dir/manage-services"; do
    [ ! -L "$f" ] || fail '辅助程序是链接，未清理。'
    if [ -e "$f" ]; then
        [ -f "$f" ] && [ "$(stat -c '%u:%g:%a' "$f")" = 0:0:700 ] || fail '辅助程序元数据不符，未清理。'
        case "$f" in
            */create-user) grep -Fxq '# Managed by codex-cli-helper: constrained customer user creation' "$f" || fail '未知辅助文件，未清理。' ;;
            */manage-services) grep -Fxq '# Managed by codex-cli-helper: project-services-v1' "$f" || fail '未知服务辅助文件，未清理。' ;;
        esac
    fi
done
for unit in codex-web-manager.service codex-web-manager.socket; do
    f=/etc/systemd/system/$unit
    [ ! -L "$f" ] || fail '管理单元是链接，未清理。'
    if [ -e "$f" ]; then
        [ -f "$f" ] && [ "$(stat -c %u "$f")" = 0 ] || fail '单元类型/属主不符。'
        grep -Fxq '# Managed by codex-cli-helper: project-services-v1' "$f" || fail '未知管理单元，未清理。'
    fi
done
old_uid=
if getent passwd "$deploy_user" >/dev/null; then
    old_uid=$(id -u "$deploy_user")
    [ "$old_uid" -gt 0 ] && [ "$(id -g "$deploy_user")" -gt 0 ] || fail '拒绝清理特权ID。'
    [ "$(getent passwd "$deploy_user" | cut -d: -f6)" = "$deploy_home" ] || fail 'Deploy HOME配置冲突。'
fi
if [ -e "$project_dir" ] || [ -L "$project_dir" ]; then
    [ -d "$project_dir" ] && [ ! -L "$project_dir" ] || fail '发布目录类型异常，未清理。'
    project_uid=$(stat -c %u "$project_dir")
    if [ -z "$old_uid" ]; then
        [ "$project_uid" -gt 0 ] || fail '发布目录由root所有，无法确认原Deploy归属。'
        getent passwd "$project_uid" >/dev/null && fail '发布目录UID仍有现存账号，无法确认为Deploy残留。'
        old_uid=$project_uid
    fi
    [ "$project_uid" = "$old_uid" ] || fail '发布目录不归原Deploy，未归档。'
    if [ -e "$project_backup_dir" ] || [ -L "$project_backup_dir" ]; then
        [ -d "$project_backup_dir" ] && [ ! -L "$project_backup_dir" ] && [ "$(stat -c '%u:%g:%a' "$project_backup_dir")" = 0:0:700 ] || fail '发布备份父目录异常。'
    else
        install -d -o root -g root -m 0700 "$project_backup_dir"
        created_project_backup=yes
    fi
    [ "$(stat -c %d "$project_dir")" = "$(stat -c %d "$project_backup_dir")" ] || fail '发布目录跨文件系统，拒绝递归复制/删除。'
    project_backup_path=$project_backup_dir/project-$(TZ=Asia/Singapore date +%Y%m%d-%H%M%S)
    [ ! -e "$project_backup_path" ] && [ ! -L "$project_backup_path" ] || fail '发布备份重名，停止。'
fi
if [ -e "$deploy_home" ] || [ -L "$deploy_home" ]; then
    if [ -z "$old_uid" ]; then
        [ -d "$deploy_home" ] && [ ! -L "$deploy_home" ] || fail '残留HOME类型异常。'
        old_uid=$(stat -c %u "$deploy_home")
        [ "$old_uid" -gt 0 ] || fail '拒绝归档root所有的HOME。'
        if getent passwd "$old_uid" >/dev/null; then fail '残留HOME的UID已被现有账号使用，先核对归属。'; fi
    fi
    [ -d "$deploy_home" ] && [ ! -L "$deploy_home" ] && [ "$(stat -c %u "$deploy_home")" = "$old_uid" ] || fail 'HOME类型/属主异常。'
    if [ -e "$backup_dir" ] || [ -L "$backup_dir" ]; then
        [ -d "$backup_dir" ] && [ ! -L "$backup_dir" ] && [ "$(stat -c '%u:%g:%a' "$backup_dir")" = 0:0:700 ] || fail '备份父目录异常。'
    else
        install -d -o root -g root -m 0700 "$backup_dir"
        created_backup=yes
    fi
    [ "$(stat -c %d "$deploy_home")" = "$(stat -c %d "$backup_dir")" ] || fail 'HOME与备份不在同一文件系统；拒绝退化成递归复制/删除。'
    backup_path=$backup_dir/deploy-$(TZ=Asia/Singapore date +%Y%m%d-%H%M%S)
    [ ! -e "$backup_path" ] && [ ! -L "$backup_path" ] || fail '本秒备份重名，停止。'
fi
# 只停本项目管理进程，不杀SSH会话或客户CLI。退出Deploy会话后再清理。
for unit in codex-web-manager.socket codex-web-manager.service; do
    if [ -f "/etc/systemd/system/$unit" ]; then
        /usr/bin/systemctl disable --now "$unit"
    fi
done
if [ -n "$old_uid" ] && pgrep -u "$old_uid" >/dev/null; then
    fail 'Deploy仍有会话/进程；请退出后重试，未强杀、未删除账号。管理服务可能已停止。'
fi
# 保留项目配置时，先保护仅供Deploy读取的令牌，避免删除组后GID复用。
token=/etc/codex-web-monitor/bootstrap-deploy.token
if [ -e "$token" ] || [ -L "$token" ]; then
    [ -f "$token" ] && [ ! -L "$token" ] && [ "$(stat -c %u "$token")" = 0 ] || fail 'Deploy初始化令牌元数据异常，停止。'
    [ ! -L /etc/codex-web-monitor ] && [ "$(stat -c %u /etc/codex-web-monitor)" = 0 ] || fail '配置父目录异常。'
    mode=$(stat -c %a /etc/codex-web-monitor)
    [ "$((0$mode & 0022))" -eq 0 ] || fail '配置父目录可被普通用户改写。'
    chgrp root "$token"
    chmod 0600 "$token"
fi
# 先封存在root私有父目录，再删除身份，防止孤立UID代码留在公开发布路径。
if [ -d "$project_dir" ]; then
    mv -T -- "$project_dir" "$project_backup_path"
    printf '原发布目录已原子归档：%s\n' "$project_backup_path"
fi
if [ -d "$deploy_home" ]; then
    [ "$(stat -c %u "$deploy_home")" = "$old_uid" ] || fail 'HOME现场已改变，未移动。'
    mv -T -- "$deploy_home" "$backup_path"
    printf '原HOME已原子保存：%s\n' "$backup_path"
fi
# 独立删除脚本完整匹配当前或已知旧版规则；HOME/发布目录先私有归档后才删身份。
sh "$script_dir/delete-deploy-user.sh" --identity-only
for unit in codex-web-manager.service codex-web-manager.socket; do
    rm -f -- "/etc/systemd/system/$unit"
done
rm -f -- /opt/codex-web-provision/create-user /opt/codex-web-provision/manage-services
rm -f -- /opt/codex-web-provision/.services.lock
if [ -d "$helper_dir" ] && [ ! -L "$helper_dir" ]; then
    rmdir -- "$helper_dir" 2>/dev/null || :
fi
/usr/bin/systemctl daemon-reload
echo '准备阶段Deploy身份/本工具授权和辅助入口已清理；HOME/程序保留于root私有备份，业务数据和Gateway/客户身份保留。'
echo '需要重建时root运行同目录create-deploy-user.sh；不要删除客户账号或业务数据。'
)
