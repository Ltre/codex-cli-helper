#!/bin/sh
# 仅清理Deploy身份及其管理入口；默认预览，--apply才实际执行。
# 仅用于应用尚未安装的准备阶段；HOME/发布目录原子归档，不递归删除。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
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
printf '%s\n' '范围：撤销本工具sudo，删除Deploy账号/空组，移除受管辅助程序。'
printf '%s\n' '准备期独立运维 Shell 的程序、模板及空运行目录一并清理，有客户授权或实例时停止。'
printf '%s\n' 'HOME保留到 /home/.codex-web-deploy-backups/ 的root私有备份；不递归删除。'
printf '%s\n' '发布目录也原子归档到 /opt/.codex-web-deploy-backups/，避免删号后旧UID被复用而接管代码。'
printf '%s\n' '仅限应用服务尚未安装的准备阶段；保留Gateway账号、全局数据库和全部客户目录/CLI。'
if [ "$action" = preview ]; then
    echo '这是预览，无修改。由root运行 sh delete-deploy-user.sh --apply 才执行。'
    exit 0
fi
[ "$(id -u)" = 0 ] || { echo '执行清理需要管理员/root。' >&2; exit 1; }
fail() { printf '%s\n' "$1" >&2; exit 1; }
for cmd in stat getent id cut pgrep userdel groupdel mv date grep install; do
    command -v "$cmd" >/dev/null || fail '缺少系统工具，未清理。'
done
for p in / /home /etc /etc/sudoers.d /opt; do
    [ -d "$p" ] && [ ! -L "$p" ] && [ "$(stat -c %u:%g "$p")" = 0:0 ] || fail '系统父目录异常，未清理。'
    mode=$(stat -c %a "$p")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '系统父目录可被普通用户改写，未清理。'
done
# 在停止进程/归档前核对完整授权，避免发现未知政策时HOME已被移动。
sudo_file=/etc/sudoers.d/codex-web-deploy
service_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service'
previous_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'
sudo_rule='codex-web-deploy ALL=(root) NOPASSWD: NOSETENV: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: /opt/codex-web-provision/create-user "", /opt/codex-web-provision/manage-services ""'
sudo_rs_rule=${sudo_rule%%NOLOG_INPUT:*}${sudo_rule#*NOLOG_INPUT: }
[ ! -L "$sudo_file" ] || fail 'sudoers目标为链接，未清理。'
if [ -e "$sudo_file" ]; then
    [ -f "$sudo_file" ] && [ "$(stat -c '%u:%g:%a' "$sudo_file")" = 0:0:440 ] || fail 'sudoers元数据异常，未清理。'
    current_rule=$(cat "$sudo_file")
    [ "$current_rule" = "$sudo_rule" ] || [ "$current_rule" = "$sudo_rs_rule" ] || [ "$current_rule" = "$previous_rule" ] || [ "$current_rule" = "$service_rule" ] || fail '未知sudo政策，未清理。'
fi
[ ! -L "$helper_dir" ] || fail '辅助目录是链接，未清理。'
if [ -e "$helper_dir" ]; then
    [ -d "$helper_dir" ] && [ "$(stat -c %u:%g "$helper_dir")" = 0:0 ] || fail '辅助目录属主/类型异常。'
    mode=$(stat -c %a "$helper_dir")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '辅助目录可被普通用户改写。'
fi
service_lock=$helper_dir/.services.lock
[ ! -L "$service_lock" ] || fail '服务锁路径为链接，未清理。'
if [ -e "$service_lock" ]; then
    [ -f "$service_lock" ] && [ "$(stat -c '%u:%g:%a:%s' "$service_lock")" = 0:0:600:0 ] || fail '服务锁元数据异常，未清理。'
fi
if [ -d "$helper_dir" ]; then
    [ -x /usr/bin/flock ] || fail '缺少flock，未清理。'
    exec 9> "$service_lock"
    /usr/bin/flock -n 9 || fail '受限部署操作正在执行，未清理。'
fi
# 仅保护已进入部署阶段的主机；不存在这些文件是正常准备状态，不调用systemctl。
for unit_root in /etc/systemd/system /run/systemd/system /usr/lib/systemd/system /lib/systemd/system; do
    for unit_file in "$unit_root"/codex-web-*.service "$unit_root"/codex-web-*.socket; do
        if [ -e "$unit_file" ] || [ -L "$unit_file" ]; then fail '已有业务单元文件；账号准备期删除工具不执行应用卸载。'; fi
    done
done
if [ -e /etc/codex-web-monitor ] || [ -L /etc/codex-web-monitor ]; then fail '已有部署配置；请按部署阶段卸载流程处理，未删除。'; fi
source_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
shell_source=$source_dir/customer-shell/provision.py
[ -x /usr/bin/python3 ] && [ -f "$shell_source" ] && [ ! -L "$shell_source" ] || fail '请使用同版完整初装目录及系统 Python 清理。'
[ "$(stat -c '%u:%g' "$shell_source")" = 0:0 ] || fail '清理辅助源码必须由 root 管理。'
mode=$(stat -c %a "$shell_source")
[ "$((0$mode & 0022))" -eq 0 ] || fail '清理辅助源码允许非 root 写入。'
check_source=$source_dir/customer-shell
while :; do
    [ -d "$check_source" ] && [ ! -L "$check_source" ] && [ "$(stat -c '%u:%g' "$check_source")" = 0:0 ] || fail '清理源码父目录不可信。'
    mode=$(stat -c %a "$check_source")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '清理源码父目录允许非 root 写入。'
    [ "$check_source" = / ] && break
    check_source=$(dirname -- "$check_source")
done
/usr/bin/python3 -I "$shell_source" cleanup-check
for f in "$helper_dir/create-user" "$helper_dir/manage-services" "$helper_dir/manage-customers"; do
    [ ! -L "$f" ] || fail '辅助程序是链接，未清理。'
    if [ -e "$f" ]; then
        [ -f "$f" ] && [ "$(stat -c '%u:%g:%a' "$f")" = 0:0:700 ] || fail '辅助程序元数据不符，未清理。'
        case "$f" in
            */create-user) grep -Fxq '# Managed by codex-cli-helper: constrained customer user creation' "$f" || fail '未知辅助文件，未清理。' ;;
            */manage-services) grep -Fxq '# Managed by codex-cli-helper: project-services-v1' "$f" || fail '未知服务辅助文件，未清理。' ;;
            */manage-customers) grep -Fxq '# Managed by codex-cli-helper: constrained customer cleanup v1' "$f" || fail '未知客户清理文件，未清理。' ;;
        esac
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
if [ -n "$old_uid" ]; then
    if pgrep -u "$old_uid" >/dev/null; then
        fail 'Deploy仍有会话/进程；请退出后重试，未强杀、未删除账号。'
    else
        process_query_status=$?
        [ "$process_query_status" -eq 1 ] || fail '无法可靠查询Deploy进程，未归档或删除。'
    fi
fi
/usr/bin/python3 -I "$shell_source" cleanup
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
# 同一脚本内完成身份删除，不能用内部参数跳过HOME配置/归档检查。
if [ -e "$sudo_file" ]; then
    [ "$(cat "$sudo_file")" = "$current_rule" ] || fail '授权现场已改变，未删除。'
    rm -f -- /etc/sudoers.d/codex-web-deploy
fi
if getent passwd "$deploy_user" >/dev/null; then userdel "$deploy_user"; fi
if getent group "$deploy_user" >/dev/null; then
    group_record=$(getent group "$deploy_user")
    [ "$(printf '%s\n' "$group_record" | cut -d: -f3)" -gt 0 ] || fail '拒绝删除GID0。'
    [ -z "$(printf '%s\n' "$group_record" | cut -d: -f4)" ] || fail '同名组仍有成员，已保留。'
    groupdel "$deploy_user"
fi
rm -f -- /opt/codex-web-provision/create-user /opt/codex-web-provision/manage-services /opt/codex-web-provision/manage-customers
rm -f -- /opt/codex-web-provision/.services.lock
if [ -d "$helper_dir" ] && [ ! -L "$helper_dir" ]; then
    rmdir -- "$helper_dir" 2>/dev/null || :
fi
echo '准备阶段Deploy身份/本工具授权和辅助入口已清理；HOME/程序保留于root私有备份，业务数据和Gateway/客户身份保留。'
echo '需要重建时root运行同目录create-deploy-user.sh；不要删除客户账号或业务数据。'
)
