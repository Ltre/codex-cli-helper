#!/bin/sh
# 兼容旧命令；完整预检/归档/删除均在delete-deploy-user.sh。
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
[ -f "$script_dir/delete-deploy-user.sh" ] && [ ! -L "$script_dir/delete-deploy-user.sh" ] || { echo '缺少delete-deploy-user.sh普通文件。' >&2; exit 1; }
exec /bin/sh "$script_dir/delete-deploy-user.sh" "$@"
