#!/bin/sh
# Deploy 登录后运行的只读检查；不执行 helper，不创建/删除文件、账号或服务。
(
set -u
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
[ "$#" -eq 0 ] || { echo '本脚本不接受参数。' >&2; exit 1; }
for cmd in id getent cut stat sudo grep; do
    command -v "$cmd" >/dev/null 2>&1 || { echo "缺少 $cmd，未安装。" >&2; exit 1; }
done
user=codex-web-deploy
home_dir=/home/codex-web-deploy
project=/opt/codex-web-monitor
helper_dir=/opt/codex-web-provision
helper=/opt/codex-web-provision/create-user
services=/opt/codex-web-provision/manage-services
customer_cleanup=/opt/codex-web-provision/manage-customers
shell_provision=/usr/local/lib/codexch-customer-shell/provision
[ "$(id -un)" = "$user" ] && [ "$(id -u)" -gt 0 ] || {
    echo '请以 codex-web-deploy 登录后运行，不要加 sudo。' >&2; exit 1;
}
passed=0 failed=0 skipped=0
pass() { passed=$((passed + 1)); printf 'PASS %s\n' "$1"; }
fail() { failed=$((failed + 1)); printf 'FAIL %s\n' "$1"; }
skip() { skipped=$((skipped + 1)); printf 'SKIP %s\n' "$1"; }
check() { label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }
metadata() {
    [ ! -L "$1" ] && [ "$(stat -c '%F:%u:%g:%a' -- "$1" 2>/dev/null)" = "$2" ]
}
trusted_parent() {
    [ -d "$1" ] && [ ! -L "$1" ] && [ "$(stat -c %u:%g -- "$1" 2>/dev/null)" = 0:0 ] || return 1
    parent_mode=$(stat -c %a -- "$1" 2>/dev/null) || return 1
    [ "$((0$parent_mode & 0022))" -eq 0 ]
}
uid=$(id -u)
gid=$(id -g)
printf 'Deploy UID=%s GID=%s\n' "$uid" "$gid"
check '主 GID 非 0' test "$gid" -gt 0
check '主组为 Deploy 私有组' test "$(id -gn)" = "$user"
check '无额外附加组' test "$(id -G)" = "$gid"
check '账号 HOME/Bash 配置' test "$(getent passwd "$user" | cut -d: -f6-7)" = "$home_dir:/bin/bash"
check '当前 HOME 环境变量正确' test "${HOME:-}" = "$home_dir"
check 'HOME 属主/组/0700，且非链接' metadata "$home_dir" "directory:$uid:$gid:700"
check '/home 父目录可信' trusted_parent /home
check '/opt 父目录可信' trusted_parent /opt
check '发布目录属主/组/0755，且非链接' metadata "$project" "directory:$uid:$gid:755"
check 'Deploy 有发布目录写权限（未实际写文件）' test -w "$project"
check 'Deploy 可进入发布目录' test -x "$project"
check 'Deploy 不能写 /opt 父目录' test ! -w /opt
check '辅助目录 root:root/0755，且非链接' metadata "$helper_dir" 'directory:0:0:755'
check '辅助程序为 root:root/0700 普通文件，且非链接' metadata "$helper" 'regular file:0:0:700'
check 'Deploy 不能直接读取辅助程序' test ! -r "$helper"
check 'Deploy 不能改写辅助程序' test ! -w "$helper"
check 'Deploy 不能直接执行辅助程序' test ! -x "$helper"
check 'Deploy 不能改写辅助目录' test ! -w "$helper_dir"
check '服务辅助程序为 root:root/0700，且非链接' metadata "$services" 'regular file:0:0:700'
check 'Deploy 不能改写服务辅助程序' test ! -w "$services"
check '客户清理辅助程序为 root:root/0700 普通文件，且非链接' metadata "$customer_cleanup" 'regular file:0:0:700'
if metadata "$shell_provision" 'regular file:0:0:755' && trusted_parent /usr/local/lib/codexch-customer-shell; then
    check '独立运维 Shell 安装、授权及 Socket 就绪' "$shell_provision" verify
else
    fail '独立运维 Shell 校验程序缺失或权限异常，请运行同版完整 root 初始化'
fi
if password_line=$(passwd -S "$user" 2>/dev/null); then
    check 'Deploy 已设置且未锁定登录密码' test "$(printf '%s\n' "$password_line" | cut -d' ' -f2)" = P
else
    skip '无法查询自己的密码状态，需 root 核对 passwd -S'
fi

# 所有 sudo 调用必须带 -l：只查询授权，绝不执行后面的目标命令。
deny_query() {
    label=$1
    shift
    if query_message=$(sudo -n -l -- "$@" 2>&1); then
        fail "$label：意外允许"
        return
    else
        query_status=$?
    fi
    if printf '%s\n' "$query_message" | grep -Eq 'parse error|syntax error|password.*required|unable to|error initializing|authentication failure'; then
        skip "$label：查询故障，不能认定拒绝"
    elif [ "$query_status" -eq 1 ] && [ -z "$query_message" ]; then
        # 外层完整清单查询已成功；sudo -l COMMAND 对政策不允许的命令可静默退出1。
        pass "$label（政策拒绝：退出1、无诊断，仅查询）"
    elif printf '%s\n' "$query_message" | grep -Eq 'not allowed|not permitted|may not run'; then
        pass "$label（明确拒绝，仅查询）"
    else
        skip "$label：查询未获许可但未明确原因，结合完整清单核对"
    fi
}
if sudo -n -l >/dev/null 2>&1; then
    for action in start stop restart; do
        check "sudo 允许固定 Gateway $action（仅查询）" sudo -n -l -- /usr/bin/systemctl "$action" codex-web-gateway.service
    done
    check 'sudo 允许无参数辅助入口（仅查询）' sudo -n -l -- "$helper"
    check 'sudo 允许无参数项目服务入口（仅查询）' sudo -n -l -- "$services"
    for target in /bin/sh /usr/sbin/useradd; do
        if [ ! -x "$target" ]; then
            skip "不存在 $target，未查询该拒绝样本"
        else
            deny_query "sudo 拒绝 $target" "$target"
        fi
    done
    deny_query '客户helper拒绝额外参数' "$helper" unexpected
    deny_query '服务helper拒绝命令行参数' "$services" unexpected
    deny_query '拒绝控制SSH服务' /usr/bin/systemctl restart ssh.service
    printf '\n有效sudo清单：仅应包含Gateway三个动作、客户创建及项目服务两个零参数入口。\n'
    sudo -n -l
else
    skip '无法免交互列出 sudo 权限；不尝试提权，需 root 核对'
fi
printf '\n结果：PASS=%s FAIL=%s SKIP=%s\n' "$passed" "$failed" "$skipped"
echo '已检查独立运维 Shell 安装及现有客户监听。实际 PTY/EXEC、客户开通和业务发布需要单独验收。'
[ "$failed" -eq 0 ] || exit 1
[ "$skipped" -eq 0 ] || exit 2
)
