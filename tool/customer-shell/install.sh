#!/bin/bash -p
# 兼容旧的独立安装入口。新机运行 create-deploy-user/create-deploy-user.sh。
set -euo pipefail
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
directory=$(cd -- "$(dirname -- "$0")" && pwd -P)
exec /bin/bash -p "$directory/../create-deploy-user/customer-shell/install.sh" "$@"
