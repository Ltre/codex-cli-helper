#!/bin/sh
# Deploy手动管理本项目的固定systemd服务，不接受任意单元或Shell命令。
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
if [ "$#" -gt 1 ]; then echo '用法：sh manage-server.sh [prepare|start|restart|stop|status|logs]' >&2; exit 1; fi
action=${1:-start}
case "$action" in
    启动) action=start ;;
    重启) action=restart ;;
    停止) action=stop ;;
    prepare|start|restart|stop|status|logs) ;;
    *) echo '仅支持prepare/start/restart/stop/status/logs。' >&2; exit 1 ;;
esac
[ "$(id -un)" = codex-web-deploy ] && [ "$(id -u)" -gt 0 ] || { echo '请使用codex-web-deploy账号运行。' >&2; exit 1; }
helper=/opt/codex-web-provision/manage-services
[ -f "$helper" ] && [ ! -L "$helper" ] || { echo '受限服务入口尚未正确安装，请先完成管理员一次准备。' >&2; exit 1; }
printf '%s\n' "$action" | sudo -n "$helper"
case "$action" in
    start|restart|prepare) printf 'status\n' | sudo -n "$helper" ;;
esac
echo '服务端客户入口：127.0.0.1:3210；后台入口：127.0.0.1:3211。'
echo '在浏览器所在电脑手动建立SSH隧道后，再访问你指定的本机端口。'
