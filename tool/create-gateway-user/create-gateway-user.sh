#!/bin/sh
# 目的：为公共 Web Gateway 建立独立低权限身份，与业务用户的 Worker/CLI 隔离。
# 只创建一个系统用户和同名组，不建 HOME/项目目录，不安装软件或创建服务。
# 由服务器管理员执行：sh create-gateway-user.sh
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

gateway_user=codex-web-gateway

if [ "$(id -u)" != 0 ]; then
    printf '%s\n' '请由管理员以 root 执行；不要给业务用户增加 sudo。' >&2
    exit 1
fi

if getent passwd "$gateway_user" >/dev/null; then
    printf '%s\n' 'Gateway 同名账号已存在，本次不修改；请先核验其用途和权限。'
    exit 0
fi
if getent group "$gateway_user" >/dev/null; then
    printf '%s\n' '已有同名组，停止创建，避免挪用。' >&2
    exit 1
fi

gateway_shell=/usr/sbin/nologin
[ -x "$gateway_shell" ] || gateway_shell=/sbin/nologin
if [ ! -x "$gateway_shell" ]; then
    printf '%s\n' '未找到 nologin，未创建账号。' >&2
    exit 1
fi

# 不设置密码，useradd 默认锁定密码；-G '' 避免默认附加组。
useradd -r -U -M -G '' -d /nonexistent -s "$gateway_shell" \
    -c 'Codex CLI Web Monitor Gateway' "$gateway_user"

printf '%s\n' 'Gateway 专用系统账号已创建，未授予 sudo，未配置 SSH 登录。'
id "$gateway_user"
)
