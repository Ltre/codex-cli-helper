#!/usr/bin/env bash
# delete-user.sh — 彻底删除用户及其所有残留
# 用法: sudo bash delete-user.sh <用户名>
# 示例: sudo bash delete-user.sh pengge
set -uo pipefail

USER_NAME="${1:?用法: sudo bash delete-user.sh <用户名>}"

# 防御: 用户名不能为空, 不能含路径分隔符或危险字符 (防止 rm -rf 误删系统目录)
if [[ -z "$USER_NAME" || "$USER_NAME" == *"/"* || "$USER_NAME" == *".."* ]]; then
  echo "[错误] 非法用户名: '$USER_NAME'" >&2
  exit 1
fi

if [[ $EUID -ne 0 ]]; then
  echo "请用 sudo 运行" >&2
  exit 1
fi

if ! id "$USER_NAME" &>/dev/null; then
  echo "用户 $USER_NAME 不存在" >&2
  exit 1
fi

# 先记 uid, 删除后按 uid 查残留 (用户删了之后按名字查不到)
USER_UID=$(id -u "$USER_NAME")

# 家目录绝对路径 (rm -rf 的目标)
USER_HOME="/home/${USER_NAME}"

# 防御: 确认家目录路径是 /home/<用户名> 格式, 不是 /home/ 或 / 等系统目录
if [[ "$USER_HOME" != "/home/"* || "$USER_HOME" == "/home/" ]]; then
  echo "[错误] 家目录路径异常: $USER_HOME" >&2
  exit 1
fi

echo "==> 删除前检查 $USER_NAME (uid=$USER_UID)"
echo "    家目录: $USER_HOME"
if [[ -d "$USER_HOME" ]]; then
  du -sh "$USER_HOME" 2>/dev/null | awk '{print "    家目录大小: "$1}'
fi

# 确认删除
read -rp "确认删除用户 $USER_NAME 及其家目录? [y/N] " confirm
if [[ "$confirm" != "y" && "$confirm" != "Y" ]]; then
  echo "已取消"
  exit 0
fi

echo "==> 删除用户"
if ! userdel -r "$USER_NAME"; then
  echo "  userdel -r 失败, 尝试分步处理..."
  userdel "$USER_NAME" || echo "  [警告] userdel 也失败, 用户可能已部分删除"
  if [[ -d "$USER_HOME" ]]; then
    rm -rf "$USER_HOME"
    echo "  家目录已手动删除"
  fi
fi

# 清理残留
echo "==> 清理残留"
# 邮件队列
rm -rf "/var/mail/${USER_NAME}" 2>/dev/null || true
# at 任务 — 先查再删, 避免 atq -u 对已删用户报错
if command -v atq &>/dev/null; then
  while read -r job_id _; do
    [[ -n "$job_id" ]] && atrm "$job_id" 2>/dev/null || true
  done < <(atq -u "$USER_NAME" 2>/dev/null)
fi
# 杀掉该用户所有残留进程
pkill -u "$USER_NAME" 2>/dev/null || true
# systemd linger 标记
rm -rf "/var/lib/systemd/linger/${USER_NAME}" 2>/dev/null || true

echo "==> 验证"
if id "$USER_NAME" &>/dev/null; then
  echo "  [警告] 用户仍存在"
else
  echo "  用户已删除"
fi

if [[ -d "$USER_HOME" ]]; then
  echo "  [警告] 家目录仍存在: $USER_HOME"
else
  echo "  家目录已删除"
fi

# 按 uid 查残留 (用户已删, 按名字查不到; 排除 /proc /sys /root/.nvm)
RESIDUAL=$(find / -uid "$USER_UID" \
  -not -path '/proc/*' \
  -not -path '/sys/*' \
  -not -path '/root/.nvm/*' \
  -not -path "$USER_HOME/*" \
  2>/dev/null | head -10)
if [[ -n "$RESIDUAL" ]]; then
  echo "  [注意] 家目录外仍归 uid=$USER_UID 的文件 (多为 uid 数字巧合, 非真实残留):"
  echo "$RESIDUAL" | sed 's/^/    /'
else
  echo "  无 uid=$USER_UID 残留"
fi

echo "==> 完成"
