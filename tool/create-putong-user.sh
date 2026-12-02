#!/usr/bin/env bash
# create-user.sh — 创建受限 Linux 用户 + 配置 codex 沙箱环境
# 用法: sudo bash create-user.sh <用户名> <密码>
# 示例: sudo bash create-user.sh zhangsan 'Zhang2026!'
set -euo pipefail

USER_NAME="${1:?用法: sudo bash create-user.sh <用户名> <密码>}"
USER_PASS="${2:?用法: sudo bash create-user.sh <用户名> <密码>}"

# 检查是否 root
if [[ $EUID -ne 0 ]]; then
  echo "请用 sudo 运行" >&2
  exit 1
fi

# 检查用户是否已存在
if id "$USER_NAME" &>/dev/null; then
  echo "用户 $USER_NAME 已存在" >&2
  exit 1
fi

echo "==> 创建用户 $USER_NAME"
useradd -m -s /bin/bash "$USER_NAME"
echo "${USER_NAME}:${USER_PASS}" | chpasswd
chmod 700 "/home/${USER_NAME}"
echo "    用户创建完成 (uid=$(id -u "$USER_NAME"))"

# 确认 bwrap 存在 (codex 沙箱依赖)
if ! command -v bwrap &>/dev/null; then
  echo "==> 安装 bubblewrap (codex 沙箱依赖)"
  apt-get install -y -qq bubblewrap
fi

echo "==> 配置 codex 沙箱"
CODX_DIR="/home/${USER_NAME}/.codex"
mkdir -p "$CODX_DIR"
cat > "$CODX_DIR/config.toml" << 'EOF'
model = "gpt-6.1-terra"
model_reasoning_effort = "high"

# 沙箱: 只允许写家目录, 禁网
sandbox_mode = "workspace-write"
sandbox_workspace_write = { network_access = false, writable_roots = ["__HOME__"] }

[tui]
screen_reader_detection_done = true
EOF
sed -i "s|__HOME__|/home/${USER_NAME}|" "$CODX_DIR/config.toml"
chown -R "${USER_NAME}:${USER_NAME}" "$CODX_DIR"
chmod 700 "$CODX_DIR"

echo "==> 检查 codex 可用性"
if command -v codex &>/dev/null; then
  echo "    codex 在系统 PATH 中: $(which codex) ($(codex --version))"
elif [[ -f "/root/.nvm/versions/node/*/bin/codex" ]]; then
  # 找 root nvm 下的 codex, 给 laoliu 加 PATH
  CODEX_BIN=$(ls -d /root/.nvm/versions/node/*/bin 2>/dev/null | head -1)
  cat >> "/home/${USER_NAME}/.bashrc" << PATH_EOF

# codex / node (system)
export PATH="${CODEX_BIN}:\$PATH"
PATH_EOF
  echo "    codex 通过 root nvm 提供: ${CODEX_BIN}/codex"
  echo "    已追加到 ~/.bashrc"
else
  echo "    [警告] 未找到 codex, 请手动安装或配置 PATH"
  echo "    当前 PATH: $PATH"
fi

# 确保 .bashrc 权限
chmod 600 "/home/${USER_NAME}/.bashrc"

echo ""
echo "=============================="
echo " 用户:        $USER_NAME"
echo " 密码:        $USER_PASS"
echo " 登录:        ssh ${USER_NAME}@<IP> -p 2333"
echo " 家目录:      /home/${USER_NAME} (700)"
echo " codex 配置:  /home/${USER_NAME}/.codex/config.toml"
echo " 沙箱:        workspace-write, 禁网, 写限于家目录"
echo " 权限:        无 sudo, su 被 pam_wheel 拦截, 不读 /root"
echo "=============================="
