#!/bin/sh
# root 删除 Deploy 账号和本工具授予的服务控制权限；保留 HOME/项目数据。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
deploy_user=codex-web-deploy
sudo_file=/etc/sudoers.d/codex-web-deploy
service_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service'
sudo_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'

[ "$#" -eq 0 ] || { echo '本脚本不接受参数，也不支持 --dry-run；未执行。' >&2; exit 1; }
[ "$(id -u)" = 0 ] || { echo '请由管理员以 root 执行。' >&2; exit 1; }
if getent passwd "$deploy_user" >/dev/null; then
    [ "$(id -u "$deploy_user")" != 0 ] || { echo '拒绝删除 UID 0。' >&2; exit 1; }
fi
[ ! -L "$sudo_file" ] || { echo 'sudoers 目标是符号链接，未删除。' >&2; exit 1; }
if [ -e "$sudo_file" ]; then
    [ -f "$sudo_file" ] && [ "$(stat -c '%u:%g:%a' "$sudo_file")" = 0:0:440 ] || { echo 'sudoers 文件类型/权限异常，未删除。' >&2; exit 1; }
    current_rule=$(cat "$sudo_file")
    [ "$current_rule" = "$sudo_rule" ] || [ "$current_rule" = "$service_rule" ] || { echo 'sudoers 内容已变化，未删除，请管理员核对。' >&2; exit 1; }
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
echo 'Deploy 账号及本工具的服务控制授权已移除；HOME/项目数据及root辅助程序保留（Deploy授权已撤销），Gateway 未修改。'
)
