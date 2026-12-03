#!/bin/sh
# 临时脚本：仅清理2026-12-03现场核对的旧Deploy（UID/GID1002）。
# 不备份；会删除旧HOME及发布目录。无参数预检，--apply才执行。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
apply=no
if [ "$#" -eq 1 ] && [ "$1" = --apply ]; then apply=yes
elif [ "$#" -ne 0 ]; then echo '只接受无参数预检或--apply。' >&2; exit 1; fi
fail() { printf '%s\n' "$1" >&2; exit 1; }
[ "$(id -u)" = 0 ] || fail '请从独立root终端执行；不要在Deploy登录会话内提权运行。'
for cmd in getent id stat readlink findmnt grep pgrep usermod userdel groupdel loginctl systemctl rm rmdir sleep cut cat; do
    command -v "$cmd" >/dev/null || fail "缺少系统工具：$cmd；未清理。"
done
if grep -Fq 'user-1002.slice' /proc/self/cgroup; then fail '当前位于Deploy会话内，请换独立root终端。'; fi
for parent in / /home /opt /etc /etc/sudoers.d; do
    [ -d "$parent" ] && [ ! -L "$parent" ] && [ "$(stat -c %u:%g "$parent")" = 0:0 ] || fail '固定父目录属主/类型异常。'
    mode=$(stat -c %a "$parent")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '固定父目录可被普通用户写入。'
done
account_exists=no
if record=$(getent passwd codex-web-deploy); then
    [ "$(printf '%s\n' "$record" | cut -d: -f3,4,6)" = '1002:1002:/home/codex-web-deploy' ] || fail '账号已不是核对过的旧UID/GID/HOME，停止。'
    [ "$(id -G codex-web-deploy)" = 1002 ] || fail '旧账号组配置已改变。'
    account_exists=yes
fi
if uid_record=$(getent passwd 1002); then
    [ "$(printf '%s\n' "$uid_record" | cut -d: -f1)" = codex-web-deploy ] || fail 'UID1002已属于其他账号，停止。'
fi
if group_record=$(getent group codex-web-deploy); then
    [ "$(printf '%s\n' "$group_record" | cut -d: -f3)" = 1002 ] || fail '同名组GID已变化。'
    members=$(printf '%s\n' "$group_record" | cut -d: -f4)
    [ -z "$members" ] || [ "$members" = codex-web-deploy ] || fail '旧组有其他成员，停止。'
fi
for directory in /home/codex-web-deploy /opt/codex-web-monitor; do
    [ ! -L "$directory" ] || fail '待清理目录为链接，停止。'
    if [ -e "$directory" ]; then
        [ -d "$directory" ] && [ "$(readlink -f "$directory")" = "$directory" ] && [ "$(stat -c %u:%g "$directory")" = 1002:1002 ] || fail '目录真实路径/属主已变化，停止。'
    fi
done
mounts=$(findmnt -rn -o TARGET) || fail '不能可靠检查挂载，停止。'
if printf '%s\n' "$mounts" | grep -Eq '^(/home/codex-web-deploy|/opt/codex-web-monitor)(/|$)'; then fail '清理目录存在挂载点，停止。'; fi
[ ! -e /etc/codex-web-monitor ] && [ ! -L /etc/codex-web-monitor ] || fail '已出现部署配置，不再是本次旧状态。'
[ ! -e /var/lib/systemd/linger/codex-web-deploy ] && [ ! -L /var/lib/systemd/linger/codex-web-deploy ] || fail '旧账号linger状态已变化，停止。'
[ ! -e /opt/codex-web-provision/manage-services ] && [ ! -L /opt/codex-web-provision/manage-services ] || fail '已安装新版入口，停止临时旧版清理。'
old_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'
old_rule_alternate='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOSETENV: NOLOG_INPUT: /opt/codex-web-provision/create-user ""'
if [ -e /etc/sudoers.d/codex-web-deploy ] || [ -L /etc/sudoers.d/codex-web-deploy ]; then
    [ -f /etc/sudoers.d/codex-web-deploy ] && [ ! -L /etc/sudoers.d/codex-web-deploy ] && [ "$(stat -c %u:%g:%a /etc/sudoers.d/codex-web-deploy)" = 0:0:440 ] || fail '旧sudo文件元数据变化。'
    policy=$(cat /etc/sudoers.d/codex-web-deploy)
    [ "$policy" = "$old_rule" ] || [ "$policy" = "$old_rule_alternate" ] || fail 'sudo内容不是已知旧版，停止。'
fi
if [ -e /opt/codex-web-provision ] || [ -L /opt/codex-web-provision ]; then
    [ -d /opt/codex-web-provision ] && [ ! -L /opt/codex-web-provision ] && [ "$(stat -c %u:%g:%a /opt/codex-web-provision)" = 0:0:755 ] || fail '辅助目录元数据变化。'
    for file in /opt/codex-web-provision/* /opt/codex-web-provision/.[!.]* /opt/codex-web-provision/..?*; do
        [ -e "$file" ] || [ -L "$file" ] || continue
        [ "$file" = /opt/codex-web-provision/create-user ] || fail '辅助目录出现其他文件，停止。'
    done
fi
if [ -e /opt/codex-web-provision/create-user ] || [ -L /opt/codex-web-provision/create-user ]; then
    [ -f /opt/codex-web-provision/create-user ] && [ ! -L /opt/codex-web-provision/create-user ] && [ "$(stat -c %u:%g:%a:%s /opt/codex-web-provision/create-user)" = 0:0:700:2997 ] || fail 'helper已不是核对过的2997字节旧版。'
    grep -Fxq '# Managed by codex-cli-helper: constrained customer user creation' /opt/codex-web-provision/create-user || fail '旧helper来源标记不符。'
fi
printf '%s\n' '将清除旧Deploy UID/GID1002、旧sudo、旧create-user、整个旧HOME和发布目录（含runtime/node_modules/dist/.review）；不保留备份。'
printf '%s\n' '不删除Gateway、客户账号/数据，不碰UID1000的Node进程。'
[ "$apply" = yes ] || { echo '预检结束，无修改；确认要删除时用--apply。'; exit 0; }
if [ "$account_exists" = yes ]; then
    usermod -L -e 1 codex-web-deploy
    if pgrep -u 1002 >/dev/null; then
        # 没有登录会话时loginctl可返回非零；最终以进程已清空的后置检查为准。
        loginctl terminate-user codex-web-deploy >/dev/null 2>&1 || :
    else query_status=$?; [ "$query_status" -eq 1 ] || fail '不能可靠查询旧进程。'; fi
fi
if [ -e /run/user/1002 ]; then
    [ -d /run/user/1002 ] && [ ! -L /run/user/1002 ] && [ "$(stat -c %u:%g /run/user/1002)" = 1002:1002 ] || fail 'UID1002运行目录归属异常。'
    systemctl stop user@1002.service user-runtime-dir@1002.service
fi
for attempt in 1 2 3 4 5; do
    if pgrep -u 1002 >/dev/null; then sleep 1
    else query_status=$?; [ "$query_status" -eq 1 ] || fail '不能可靠查询旧进程。'; break; fi
done
if pgrep -u 1002 >/dev/null; then fail 'UID1002仍有进程，未删账号/目录。'
else query_status=$?; [ "$query_status" -eq 1 ] || fail '进程查询失败。'; fi
# 其他UID若正使用本项目的可执行文件/工作目录则停止，绝不杀客户进程。
for process in /proc/[0-9]*; do
    for kind in exe cwd; do
        location=$(readlink "$process/$kind" 2>/dev/null) || continue
        case "$location" in /opt/codex-web-monitor|/opt/codex-web-monitor/*) fail '仍有进程使用发布目录，未删除。';; esac
    done
done
rm -f -- /etc/sudoers.d/codex-web-deploy /opt/codex-web-provision/create-user
if [ "$account_exists" = yes ]; then userdel codex-web-deploy; fi
if getent group codex-web-deploy >/dev/null; then groupdel codex-web-deploy; fi
if [ -d /home/codex-web-deploy ]; then rm -r --one-file-system --preserve-root=all -- /home/codex-web-deploy; fi
if [ -d /opt/codex-web-monitor ]; then rm -r --one-file-system --preserve-root=all -- /opt/codex-web-monitor; fi
if [ -d /opt/codex-web-provision ]; then rmdir -- /opt/codex-web-provision; fi
if getent passwd codex-web-deploy >/dev/null || getent group codex-web-deploy >/dev/null; then fail '账号或组仍存在，未完成。'; fi
if grep -q '^codex-web-deploy:' /etc/passwd /etc/group; then fail '本地账号/组记录仍在，未完成。'
else query_status=$?; [ "$query_status" -eq 1 ] || fail '本地账号记录无法核对。'; fi
for remaining in /home/codex-web-deploy /opt/codex-web-monitor /opt/codex-web-provision /etc/sudoers.d/codex-web-deploy /run/user/1002; do
    [ ! -e "$remaining" ] && [ ! -L "$remaining" ] || fail '原路径仍有残留，未完成。'
done
echo '旧Deploy账号、组、授权、helper、HOME及发布目录已清除；现在才可重新创建Deploy。'
)
