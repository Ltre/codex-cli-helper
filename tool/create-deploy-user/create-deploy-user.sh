#!/bin/sh
# root 一次性准备Deploy发布/后台管理身份；客户业务Gateway仍由codex-web-gateway运行。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH
deploy_user=codex-web-deploy
deploy_home=/home/codex-web-deploy
gateway_user=codex-web-gateway
project_dir=/opt/codex-web-monitor
sudo_file=/etc/sudoers.d/codex-web-deploy
helper_dir=/opt/codex-web-provision
helper_file=/opt/codex-web-provision/create-user
service_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service'
sudo_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'
fail() { echo "$*" >&2; exit 1; }

[ "$#" -eq 0 ] || fail '本脚本不接受参数，也不支持 --dry-run；未执行。'
[ "$(id -u)" = 0 ] || fail '请由管理员以 root 执行。'
for cmd in useradd passwd chpasswd getent id cut stat install visudo sudo mktemp grep; do
    command -v "$cmd" >/dev/null 2>&1 || fail "缺少 $cmd，未自动安装。"
done
[ -x /bin/bash ] && [ -x /usr/bin/systemctl ] || fail '缺少 Bash 或 /usr/bin/systemctl。'
for parent in /opt /etc/sudoers.d /home; do
    [ -d "$parent" ] && [ ! -L "$parent" ] || fail "目录异常：$parent"
    [ "$(stat -c %u "$parent")" = 0 ] || fail "目录不由 root 所有：$parent"
    mode=$(stat -c %a "$parent")
    [ "$((0$mode & 0022))" -eq 0 ] || fail "目录允许非 root 写入：$parent"
done
[ ! -L "$project_dir" ] || fail '项目目录是符号链接，未修改。'
if [ -e "$project_dir" ]; then
    [ -d "$project_dir" ] || fail '项目路径已存在且不是目录。'
fi
[ ! -L "$sudo_file" ] || fail 'sudoers 目标是符号链接，未修改。'
if [ -e "$sudo_file" ]; then
    [ -f "$sudo_file" ] || fail 'sudoers 目标不是普通文件。'
    [ "$(stat -c '%u:%g:%a' "$sudo_file")" = 0:0:440 ] || fail '已有 sudoers 文件属主/权限异常，未覆盖。'
    current_rule=$(cat "$sudo_file")
    [ "$current_rule" = "$sudo_rule" ] || [ "$current_rule" = "$service_rule" ] || fail '已有同名 sudoers 内容不同，未覆盖。'
fi

[ ! -L "$helper_dir" ] || fail '辅助程序目录是符号链接，未修改。'
if [ -e "$helper_dir" ]; then
    [ -d "$helper_dir" ] && [ "$(stat -c %u "$helper_dir")" = 0 ] || fail '辅助程序目录必须由root管理。'
    helper_mode=$(stat -c %a "$helper_dir")
    [ "$((0$helper_mode & 0022))" -eq 0 ] || fail '辅助程序目录允许非root写入。'
fi
[ ! -L "$helper_file" ] || fail '辅助程序目标是符号链接，未覆盖。'
if [ -e "$helper_file" ]; then
    [ -f "$helper_file" ] && [ "$(stat -c '%u:%g:%a' "$helper_file")" = 0:0:700 ] || fail '已有辅助程序属主/权限异常。'
    grep -Fxq '# Managed by codex-cli-helper: constrained customer user creation' "$helper_file" || fail '同名辅助程序不是本工具管理的文件。'
fi
getent passwd "$gateway_user" >/dev/null || fail '请先准备 Gateway 账号。'
[ "$(id -u "$gateway_user")" -gt 0 ] || fail 'Gateway 不得为 root。'
case "$(getent passwd "$gateway_user" | cut -d: -f7)" in
    /usr/sbin/nologin|/sbin/nologin) ;;
    *) fail 'Gateway 应保持 nologin；请先核对现有账号。' ;;
esac
unit_state=$(/usr/bin/systemctl show -p LoadState --value codex-web-gateway.service) || fail '无法读取 systemd 状态，未准备授权。'
case "$unit_state" in
    loaded)
        [ "$(/usr/bin/systemctl show -p User --value codex-web-gateway.service)" = "$gateway_user" ] || fail '已有服务未使用 Gateway 身份，停止授权。'
        ;;
    not-found) echo '尚无 Gateway 服务；首次安装必须由管理员配置正确的运行身份。' ;;
    *) fail 'Gateway 服务处于异常或 masked 状态，请管理员核对。' ;;
esac

new_user=no
if getent passwd "$deploy_user" >/dev/null; then
    [ "$(id -u "$deploy_user")" -gt 0 ] && [ "$(id -g "$deploy_user")" -gt 0 ] || fail 'Deploy 不得使用特权 ID。'
    [ "$(id -u "$deploy_user")" != "$(id -u "$gateway_user")" ] || fail 'Deploy 与 Gateway 必须使用不同 UID。'
    [ "$(id -gn "$deploy_user")" = "$deploy_user" ] || fail 'Deploy 主组不匹配。'
    [ "$(id -G "$deploy_user")" = "$(id -g "$deploy_user")" ] || fail 'Deploy 存在额外组，请人工核对。'
    [ "$(getent passwd "$deploy_user" | cut -d: -f6-7)" = "$deploy_home:/bin/bash" ] || fail '已有账号 HOME/Shell 不匹配，未修改。'
    [ -d "$deploy_home" ] && [ ! -L "$deploy_home" ] || fail '已有 HOME 异常，未修改。'
    [ "$(stat -c %u "$deploy_home")" = "$(id -u "$deploy_user")" ] || fail 'HOME 属主不匹配。'
    home_mode=$(stat -c %a "$deploy_home")
    [ "$((0$home_mode & 0077))" -eq 0 ] || fail '已有 HOME 向其他用户或组开放，未复用；请管理员核对权限。'
else
    getent group "$deploy_user" >/dev/null && fail '已有同名组，停止创建。'
    [ ! -e "$deploy_home" ] && [ ! -L "$deploy_home" ] || fail 'HOME 已存在，未覆盖。'
    new_user=yes
fi

# 仅在 root 管理的 sudoers.d 内产生一份临时校验文件，结束时移除。
sudo_tmp=$(mktemp /etc/sudoers.d/.codex-web-deploy.XXXXXX)
helper_tmp=
trap 'rm -f -- "$sudo_tmp"; if [ -n "$helper_tmp" ]; then rm -f -- "$helper_tmp"; fi' 0
trap 'exit 1' 1 2 15
printf '%s\n' "$sudo_rule" > "$sudo_tmp"
visudo -cf "$sudo_tmp" >/dev/null
visudo -c >/dev/null
if [ ! -d "$helper_dir" ]; then
    install -d -o root -g root -m 0755 -- "$helper_dir"
fi
helper_tmp=$(mktemp "$helper_dir/.create-user.XXXXXX")
cat > "$helper_tmp" <<'CODEX_USER_HELPER'
#!/bin/bash -p
# Managed by codex-cli-helper: constrained customer user creation
# 仅 root 执行；通过标准输入接收两行：受管用户名、初始Linux密码。
set +x
set -euo pipefail
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }

[[ $(id -u) == 0 ]] || fail '需要 root 执行。'
[[ $# == 0 ]] || fail '不接受命令行参数。'
[[ ! -t 0 ]] || fail '仅供管理后端通过标准输入调用；不要在终端回显密码。'
# 按字节限长读取，明确拒绝NUL，避免Bash普通read静默跳过NUL。
read_field() {
    local field_name=$1 field_limit=$2 field_value= input_character= read_seconds=
    local read_deadline=$((SECONDS + 10))
    while :; do
        read_seconds=$((read_deadline - SECONDS))
        (( read_seconds > 0 )) || fail '读取输入超时。'
        IFS= read -r -t "$read_seconds" -n 1 -d '' input_character || fail '输入缺少完整行或超时。'
        [[ -n $input_character ]] || fail '输入不能包含NUL。'
        if [[ $input_character == $'\n' ]]; then
            printf -v "$field_name" '%s' "$field_value"
            return
        fi
        (( ${#field_value} < field_limit )) || fail '输入过长。'
        field_value+=$input_character
    done
}
read_field account 32
[[ $account =~ ^codex-user-[a-z][a-z0-9-]{0,20}$ ]] || fail '仅允许 codex-user- 前缀、总长不超过32的受管普通账号名。'
read_field password 256
[[ -n $password && ${#password} -le 256 && ! $password =~ [[:cntrl:]] ]] || fail '密码为空、过长或包含控制字符。'
if IFS= read -r -t 2 -n 1 -d '' extra; then
    unset password
    fail '只接受用户名和密码两行。'
else
    input_status=$?
    [[ $input_status == 1 ]] || { unset password; fail '输入必须在两行后关闭。'; }
fi

[[ -d /home && ! -L /home ]] || { unset password; fail '/home 路径异常。'; }
[[ $(stat -c %u /home) == 0 ]] || { unset password; fail '/home 必须由 root 所有。'; }
home_mode=$(stat -c %a /home)
(( (8#$home_mode & 0022) == 0 )) || { unset password; fail '/home 不能允许普通用户写入父目录。'; }
getent passwd "$account" >/dev/null && { unset password; fail '账号已存在，不修改其密码或权限。'; }
getent group "$account" >/dev/null && { unset password; fail '同名组已存在，停止创建。'; }
customer_home="/home/$account"
[[ ! -e $customer_home && ! -L $customer_home ]] || { unset password; fail 'HOME已存在，不覆盖。'; }

/usr/sbin/useradd -m -U -G '' -K UID_MIN=1000 -K GID_MIN=1000 \
    -d "$customer_home" -s /bin/bash -c 'Codex Web customer' "$account"
chmod 700 "$customer_home"
if ! printf '%s:%s\n' "$account" "$password" | /usr/sbin/chpasswd; then
    unset password
    fail '账号已创建但密码设置失败，未自动删除；需要管理员处理。'
fi
unset password
printf '{"linuxUser":"%s","uid":%s,"gid":%s}\n' "$account" "$(id -u "$account")" "$(id -g "$account")"
CODEX_USER_HELPER
/bin/bash -n "$helper_tmp"
if [ "$new_user" = yes ]; then
    useradd -m -U -G '' -d "$deploy_home" -s /bin/bash \
        -c 'Codex CLI Web Monitor deployment only' "$deploy_user"
    chmod 700 "$deploy_home"
fi

# 只设置项目目录本身，不递归改权、不开放整个 /opt。
install -d -o "$deploy_user" -g "$deploy_user" -m 0755 -- "$project_dir"
install -o root -g root -m 0700 -- "$helper_tmp" "$helper_file"
install -o root -g root -m 0440 -- "$sudo_tmp" "$sudo_file"
visudo -c >/dev/null
sudo -n -l -U "$deploy_user" /usr/bin/systemctl restart codex-web-gateway.service >/dev/null || fail '限定规则未生效，请管理员核对 sudoers 包含目录；账号/目录可能已准备。'

sudo -n -l -U "$deploy_user" "$helper_file" >/dev/null || fail '用户创建辅助程序授权未生效。'

if [ "$new_user" = yes ]; then
    echo '请交互设置 Deploy 登录密码；密码不写入脚本或日志：'
    passwd "$deploy_user"
else
    echo '已有 Deploy 账号的密码保持不变；如需设置，由 root 执行 passwd codex-web-deploy。'
fi
echo 'Deploy 账号及项目发布权限已准备；实际 SSH 和服务运行仍需服务器验证。'
id "$deploy_user"
echo '发布目录：/opt/codex-web-monitor/；只存放应用产物，不存放认证秘密。'
echo '仅授权固定服务控制和受限客户账号创建；不加入root组，不授予任意sudo。'
echo '辅助程序：/opt/codex-web-provision/create-user（root:root 0700，标准输入调用）。'
echo '首次服务单元由管理员安装，必须由 root 维护并配置 User=codex-web-gateway；本脚本不创建空服务。'
)
