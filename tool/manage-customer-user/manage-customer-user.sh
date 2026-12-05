#!/bin/sh
# 服务器端：默认只扫描；--delete 必须携带上次扫描的确认值。
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
case "$#:${1-}" in
    1:*) uid=$1; operation=customer-scan; confirmation= ;;
    3:--delete) uid=$2; operation=customer-delete; confirmation=$3 ;;
    *) echo '用法：sh manage-customer-user.sh UID；核对后 sh manage-customer-user.sh --delete UID 扫描确认值' >&2; exit 1 ;;
esac
case "$uid" in ''|*[!0-9]*) echo 'UID必须为普通用户数字UID' >&2; exit 1;; esac
[ "$uid" -ge 1000 ] && [ "$uid" -lt 65534 ] || exit 1
if [ "$operation" = customer-delete ]; then
    [ "${#confirmation}" = 64 ] || exit 1
    case "$confirmation" in *[!0-9a-f]*) exit 1;; esac
    printf '即将删除UID %s及扫描确认的残留。输入 DELETE 继续：' "$uid"
    IFS= read -r answer
    [ "$answer" = DELETE ] || exit 1
    printf '%s %s %s\n' "$operation" "$uid" "$confirmation" | sudo -n /opt/codex-web-provision/manage-services
else
    printf '%s %s\n' "$operation" "$uid" | sudo -n /opt/codex-web-provision/manage-services
fi
