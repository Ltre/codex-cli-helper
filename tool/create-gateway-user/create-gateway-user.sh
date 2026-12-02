#!/bin/sh
# 创建可登录的 Gateway 专用账号，用于 SSH 部署和运行本项目。
# root 执行：sh create-gateway-user.sh；密码通过 passwd 交互设置，不写入文件。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
gateway_user=codex-web-gateway
gateway_home=/home/codex-web-gateway

[ "$(id -u)" = 0 ] || { echo '请由管理员以 root 执行。' >&2; exit 1; }
if getent passwd "$gateway_user" >/dev/null; then
    echo '账号已存在，未修改。需要重建时先运行 delete-gateway-user.sh。'
    exit 0
fi
if getent group "$gateway_user" >/dev/null; then
    echo '同名组已存在，停止创建，避免挪用。' >&2
    exit 1
fi
if [ -e "$gateway_home" ] || [ -L "$gateway_home" ]; then
    echo 'HOME 路径已存在，未覆盖；请先检查其数据和归属。' >&2
    exit 1
fi
[ -x /bin/bash ] || { echo '未找到 /bin/bash。' >&2; exit 1; }

useradd -m -U -G '' -d "$gateway_home" -s /bin/bash \
    -c 'Codex CLI Web Monitor deploy and runtime' "$gateway_user"
chmod 700 "$gateway_home"
echo '请设置该账号的登录密码（不会显示或写入脚本）：'
passwd "$gateway_user"

echo 'Gateway 登录、部署与运行账号已创建；未授予 sudo，未修改 SSH 服务配置。'
id "$gateway_user"
echo "HOME=$gateway_home  Shell=/bin/bash"
)
