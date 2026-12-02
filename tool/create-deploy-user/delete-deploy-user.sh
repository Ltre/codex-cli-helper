#!/bin/sh
# 公开删除入口：无参数预览，--apply执行准备阶段清理；内部删除须先归档。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
if [ "$#" -eq 0 ] || { [ "$#" -eq 1 ] && [ "$1" = --apply ]; }; then
    script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
    [ -f "$script_dir/cleanup-deploy-user.sh" ] && [ ! -L "$script_dir/cleanup-deploy-user.sh" ] || { echo '缺少同目录cleanup-deploy-user.sh普通文件，未执行。' >&2; exit 1; }
    exec /bin/sh "$script_dir/cleanup-deploy-user.sh" "$@"
fi
[ "$#" -eq 1 ] && [ "$1" = --identity-only ] || { echo '只支持无参数预览或--apply执行；其他参数拒绝。' >&2; exit 1; }
shift
# --identity-only仅供cleanup在完整预检和私有归档后调用；后面的路径守卫不可跳过。
deploy_user=codex-web-deploy
sudo_file=/etc/sudoers.d/codex-web-deploy
service_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service'
previous_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'
sudo_rule='codex-web-deploy ALL=(root) NOPASSWD: NOSETENV: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: /opt/codex-web-provision/create-user "", /opt/codex-web-provision/manage-services ""'

[ "$(id -u)" = 0 ] || { echo '请由管理员以 root 执行。' >&2; exit 1; }
for retained_path in /home/codex-web-deploy /opt/codex-web-monitor; do
    [ ! -e "$retained_path" ] && [ ! -L "$retained_path" ] || { echo '先用cleanup安全归档HOME/发布目录，禁止直接删号留下可被复用UID接管的文件。' >&2; exit 1; }
done
if getent passwd "$deploy_user" >/dev/null; then
    [ "$(id -u "$deploy_user")" != 0 ] && [ "$(id -g "$deploy_user")" != 0 ] || { echo '拒绝删除特权 UID/GID。' >&2; exit 1; }
    command -v pgrep >/dev/null || { echo '缺少pgrep，未删除。' >&2; exit 1; }
    if pgrep -u "$(id -u "$deploy_user")" >/dev/null; then
        echo 'Deploy仍有进程/登录会话，未撤销权限或删除；请退出会话并用cleanup脚本处理。' >&2
        exit 1
    fi
fi
[ ! -L "$sudo_file" ] || { echo 'sudoers 目标是符号链接，未删除。' >&2; exit 1; }
if [ -e "$sudo_file" ]; then
    [ -f "$sudo_file" ] && [ "$(stat -c '%u:%g:%a' "$sudo_file")" = 0:0:440 ] || { echo 'sudoers 文件类型/权限异常，未删除。' >&2; exit 1; }
    current_rule=$(cat "$sudo_file")
    [ "$current_rule" = "$sudo_rule" ] || [ "$current_rule" = "$previous_rule" ] || [ "$current_rule" = "$service_rule" ] || { echo 'sudoers 内容已变化，未删除，请管理员核对。' >&2; exit 1; }
    # 仅删除这个固定的、已核对内容的授权文件，不递归删除任何目录。
    rm -f -- /etc/sudoers.d/codex-web-deploy
fi
if getent passwd "$deploy_user" >/dev/null; then
    # 不用 -r/-f；若账号正在使用，由 userdel 拒绝，不强杀进程。
    userdel "$deploy_user"
fi
if getent group "$deploy_user" >/dev/null; then
    deploy_group=$(getent group "$deploy_user")
    [ "$(printf '%s\n' "$deploy_group" | cut -d: -f3)" != 0 ] || { echo '拒绝删除 GID 0。' >&2; exit 1; }
    if [ -n "$(printf '%s\n' "$deploy_group" | cut -d: -f4)" ]; then
        echo '同名组仍有成员，已保留。' >&2
        exit 1
    fi
    groupdel "$deploy_user"
fi
echo 'Deploy身份及本工具授权已移除；原HOME/发布目录已由调用方归档，Gateway未修改。'
)
