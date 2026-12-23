#!/bin/sh
# root 一次性准备 Deploy、受限辅助入口及独立运维 Shell。
(
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
LC_ALL=C
export PATH LC_ALL
umask 077
deploy_user=codex-web-deploy
deploy_home=/home/codex-web-deploy
gateway_user=codex-web-gateway
project_dir=/opt/codex-web-monitor
sudo_file=/etc/sudoers.d/codex-web-deploy
helper_dir=/opt/codex-web-provision
helper_file=/opt/codex-web-provision/create-user
services_file=/opt/codex-web-provision/manage-services
customers_file=/opt/codex-web-provision/manage-customers
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
services_source=$script_dir/manage-services.sh
customers_source=$script_dir/manage-customers.py
shell_source=$script_dir/customer-shell
shell_installer=$shell_source/install.sh
service_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service'
previous_rule='codex-web-deploy ALL=(root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: NOSETENV: /opt/codex-web-provision/create-user ""'
sudo_rule='codex-web-deploy ALL=(root) NOPASSWD: NOSETENV: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service, NOLOG_INPUT: /opt/codex-web-provision/create-user "", /opt/codex-web-provision/manage-services ""'
sudo_rs_rule=${sudo_rule%%NOLOG_INPUT:*}${sudo_rule#*NOLOG_INPUT: }
fail() { echo "$*" >&2; exit 1; }

[ "$#" -eq 0 ] || fail '本脚本不接受参数，也不支持 --dry-run；未执行。'
[ "$(id -u)" = 0 ] || fail '请由管理员以 root 执行。'
for cmd in useradd passwd chpasswd getent id cut stat install visudo sudo mktemp grep dirname basename cp mv chown chmod; do
    command -v "$cmd" >/dev/null 2>&1 || fail "缺少 $cmd，未自动安装。"
done
[ -x /usr/bin/python3 ] || fail '缺少Python3，未安装。'
[ -x /bin/bash ] || fail '缺少 Bash。'
[ -x /usr/sbin/useradd ] && [ -x /usr/sbin/chpasswd ] || fail '账号工具绝对路径不符。'
# 安装包必须先由操作者核对可信来源；不能靠注释标记把普通用户可改的代码提为root入口。
[ -d "$shell_source" ] && [ ! -L "$shell_source" ] &&
    [ "$(stat -c %u "$shell_source")" = 0 ] || fail '请同步完整、由 root 管理的 create-deploy-user 目录，包含 customer-shell 子目录。'
mode=$(stat -c %a "$shell_source")
[ "$((0$mode & 0022))" -eq 0 ] || fail 'customer-shell 目录允许非 root 写入。'
for source_file in "$script_dir/$(basename -- "$0")" "$services_source" "$customers_source" "$shell_installer"; do
    [ -f "$source_file" ] && [ ! -L "$source_file" ] && [ "$(stat -c %u "$source_file")" = 0 ] || fail '配套源文件须为root所有的非链接普通文件。'
    mode=$(stat -c %a "$source_file")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '源文件允许非root写入，请使用已审核的root私有副本。'
done
source_parent=$script_dir
while :; do
    [ -d "$source_parent" ] && [ ! -L "$source_parent" ] && [ "$(stat -c %u "$source_parent")" = 0 ] || fail '源码父目录须由root管理。'
    mode=$(stat -c %a "$source_parent")
    [ "$((0$mode & 0022))" -eq 0 ] || fail '源码父目录允许非root写入。'
    [ "$source_parent" = / ] && break
    source_parent=$(dirname -- "$source_parent")
done
/bin/bash -p "$shell_installer" --check || fail '独立运维 Shell 预检失败，尚未修改账号或配置。'
for parent in / /etc /opt /etc/sudoers.d /home; do
    [ -d "$parent" ] && [ ! -L "$parent" ] || fail "目录异常：$parent"
    [ "$(stat -c %u:%g "$parent")" = 0:0 ] || fail "目录不由 root 所有：$parent"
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
    [ "$current_rule" = "$sudo_rule" ] || [ "$current_rule" = "$sudo_rs_rule" ] || [ "$current_rule" = "$previous_rule" ] || [ "$current_rule" = "$service_rule" ] || fail '已有同名 sudoers 内容不同，未覆盖。'
fi

[ ! -L "$helper_dir" ] || fail '辅助程序目录是符号链接，未修改。'
if [ -e "$helper_dir" ]; then
    [ -d "$helper_dir" ] && [ "$(stat -c %u:%g "$helper_dir")" = 0:0 ] || fail '辅助程序目录必须由root管理。'
    helper_mode=$(stat -c %a "$helper_dir")
    [ "$((0$helper_mode & 0022))" -eq 0 ] || fail '辅助程序目录允许非root写入。'
fi
[ ! -L "$helper_file" ] || fail '辅助程序目标是符号链接，未覆盖。'
if [ -e "$helper_file" ]; then
    [ -f "$helper_file" ] && [ "$(stat -c '%u:%g:%a' "$helper_file")" = 0:0:700 ] || fail '已有辅助程序属主/权限异常。'
    grep -Fxq '# Managed by codex-cli-helper: constrained customer user creation' "$helper_file" || fail '同名辅助程序不是本工具管理的文件。'
fi
# Gateway及业务服务在后续部署阶段准备，这里仅安装受限权限入口。
[ ! -L "$services_file" ] || fail '服务辅助程序目标是符号链接，未覆盖。'
if [ -e "$services_file" ]; then
    [ -f "$services_file" ] && [ "$(stat -c '%u:%g:%a' "$services_file")" = 0:0:700 ] || fail '服务辅助程序类型/属主/权限异常。'
    grep -Fxq '# Managed by codex-cli-helper: project-services-v1' "$services_file" || fail '同名服务辅助程序并非本工具管理，未覆盖。'
fi
[ ! -L "$customers_file" ] || fail '客户清理目标是链接。'
if [ -e "$customers_file" ]; then
    [ -f "$customers_file" ] && [ "$(stat -c '%u:%g:%a' "$customers_file")" = 0:0:700 ] || fail '客户清理入口元数据异常。'
    grep -Fxq '# Managed by codex-cli-helper: constrained customer cleanup v1' "$customers_file" || fail '未知客户清理入口。'
fi
new_user=no
if getent passwd "$deploy_user" >/dev/null; then
    [ "$(id -u "$deploy_user")" -gt 0 ] && [ "$(id -g "$deploy_user")" -gt 0 ] || fail 'Deploy 不得使用特权 ID。'
    if getent passwd "$gateway_user" >/dev/null; then
        [ "$(id -u "$deploy_user")" != "$(id -u "$gateway_user")" ] || fail 'Deploy与Gateway存在UID冲突。'
    fi
    [ "$(id -gn "$deploy_user")" = "$deploy_user" ] || fail 'Deploy 主组不匹配。'
    [ "$(id -G "$deploy_user")" = "$(id -g "$deploy_user")" ] || fail 'Deploy 存在额外组，请人工核对。'
    [ "$(getent passwd "$deploy_user" | cut -d: -f6-7)" = "$deploy_home:/bin/bash" ] || fail '已有账号 HOME/Shell 不匹配，未修改。'
    [ -d "$deploy_home" ] && [ ! -L "$deploy_home" ] || fail '已有 HOME 异常，未修改。'
    [ "$(stat -c '%u:%g:%a' "$deploy_home")" = "$(id -u "$deploy_user"):$(id -g "$deploy_user"):700" ] || fail '已有HOME属主/组/0700不符，未修改。'
else
    getent group "$deploy_user" >/dev/null && fail '已有同名组，停止创建。'
    [ ! -e "$deploy_home" ] && [ ! -L "$deploy_home" ] || fail 'HOME 已存在，未覆盖。'
    new_user=yes
fi

# 临时文件均位于各目标的root受保护目录，校验同一副本后原子重命名发布。
stage='准备临时文件'
sudo_tmp=
helper_tmp=
services_tmp=
customers_tmp=
finish() {
    finish_status=$?
    trap - 0
    for temporary_file in "$sudo_tmp" "$helper_tmp" "$services_tmp" "$customers_tmp"; do
        [ -z "$temporary_file" ] || rm -f -- "$temporary_file" || :
    done
    if [ "$finish_status" -ne 0 ]; then
        printf '失败/中断阶段：%s。已完成步骤不会自动撤销；账号/目录/部分入口可能已生效，请先核查现场再重试。\n' "$stage" >&2
    fi
    exit "$finish_status"
}
trap finish 0
trap 'exit 1' 1 2 15
sudo_tmp=$(mktemp /etc/sudoers.d/.codex-web-deploy.XXXXXX)
case "$(sudo -V)" in
    *sudo-rs*) printf '%s\n' "$sudo_rs_rule" > "$sudo_tmp" ;;
    *) printf '%s\n' "$sudo_rule" > "$sudo_tmp" ;;
esac
chown root:root "$sudo_tmp"
chmod 0440 "$sudo_tmp"
visudo -cf "$sudo_tmp" >/dev/null
visudo -c >/dev/null
install -d -o root -g root -m 0755 -- "$helper_dir"
services_tmp=$(mktemp "$helper_dir/.manage-services.XXXXXX")
cp -- "$services_source" "$services_tmp"
grep -Fxq '# Managed by codex-cli-helper: project-services-v1' "$services_tmp" || fail '服务辅助程序来源标记不符。'
# 拒绝混装旧配套源码；这不是业务部署检查，也不扩大sudo范围。
grep -Fxq 'assert_no_sudo() {' "$services_tmp" &&
    grep -Fxq 'assert_no_sudo codex-web-gateway' "$services_tmp" &&
    grep -Fxq 'TemporaryFileSystem=/home:ro,mode=0755 /root:ro,mode=0700 /run/user:ro,mode=0755' "$services_tmp" &&
    grep -Fxq '    assert_no_sudo "$name"' "$services_tmp" &&
    grep -Fxq '  "desktopDir": "$customer_home/mydir/codex/desktop",' "$services_tmp" &&
    grep -Fxq 'NoExecPaths=$customer_home/mydir/codex/desktop' "$services_tmp" ||
    fail 'manage-services.sh版本过旧或不配套；请同步整个create-deploy-user目录后重试。'
/bin/bash -n "$services_tmp"
customers_tmp=$(mktemp "$helper_dir/.manage-customers.XXXXXX")
cp -- "$customers_source" "$customers_tmp"
grep -Fxq '# Managed by codex-cli-helper: constrained customer cleanup v1' "$customers_tmp" || fail '客户清理来源标记不符。'
/usr/bin/python3 -I -c 'import ast,sys; ast.parse(open(sys.argv[1], encoding="utf-8").read())' "$customers_tmp"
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
# 两个字段和输入结束共享10秒总时限；按字节限长，拒绝NUL。
input_deadline=$((SECONDS + 10))
read_field() {
    local field_name=$1 field_limit=$2 field_value= input_character= read_seconds=
    while :; do
        read_seconds=$((input_deadline - SECONDS))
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
[[ ${#password} -ge 12 && ${#password} -le 256 && ! $password =~ [[:cntrl:]] ]] || fail '密码须为12～256字节，且不能包含控制字符。'
read_seconds=$((input_deadline - SECONDS))
(( read_seconds > 0 )) || fail '读取输入超时。'
if IFS= read -r -t "$read_seconds" -n 1 -d '' extra; then
    unset password
    fail '只接受用户名和密码两行。'
else
    input_status=$?
    [[ $input_status == 1 ]] || { unset password; fail '输入必须在两行后关闭。'; }
fi

[[ -d /home && ! -L /home ]] || { unset password; fail '/home 路径异常。'; }
[[ $(stat -c %u:%g /home) == 0:0 ]] || { unset password; fail '/home 必须由 root 所有。'; }
home_mode=$(stat -c %a /home)
(( (8#$home_mode & 0022) == 0 )) || { unset password; fail '/home 不能允许普通用户写入父目录。'; }
customer_lock=/opt/codex-web-provision/.services.lock
[[ ! -L $customer_lock ]] || { unset password; fail '客户管理锁是链接。'; }
if [[ -e $customer_lock ]]; then
    [[ -f $customer_lock && $(stat -c '%u:%g:%a:%s' "$customer_lock") == 0:0:600:0 ]] || fail '客户管理锁元数据异常。'
fi
exec 9> "$customer_lock"
/usr/bin/flock -n 9 || { unset password; fail '另一个客户/服务操作正在执行。'; }
getent passwd "$account" >/dev/null && { unset password; fail '账号已存在，不修改其密码或权限。'; }
getent group "$account" >/dev/null && { unset password; fail '同名组已存在，停止创建。'; }
customer_home="/home/$account"
[[ ! -e $customer_home && ! -L $customer_home ]] || { unset password; fail 'HOME已存在，不覆盖。'; }
/usr/sbin/useradd -m -U -G '' -K UID_MIN=1000 -K GID_MIN=1000 -K HOME_MODE=0700 \
    -d "$customer_home" -s /bin/bash -c 'Codex Web customer' "$account"
created_uid=$(id -u "$account")
created_gid=$(id -g "$account")
[[ $created_uid -ge 1000 && $created_uid -lt 65534 && $created_gid -ge 1000 && $created_gid -lt 65534 ]] || fail '已创建账号的普通UID/GID范围不符，停止；未自动删除。'
[[ $(id -gn "$account") == "$account" && $(id -G "$account") == "$created_gid" ]] || fail '已创建账号的私有组/附加组不符。'
[[ $(getent passwd "$account" | cut -d: -f6-7) == "$customer_home:/bin/bash" ]] || fail '已创建账号的HOME/Shell不符。'
[[ -d $customer_home && ! -L $customer_home && $(stat -c '%u:%g:%a' "$customer_home") == "$created_uid:$created_gid:700" ]] || fail '已创建账号的HOME元数据不符。'
if ! printf '%s:%s\n' "$account" "$password" | /usr/sbin/chpasswd; then
    unset password
    fail '账号已创建但密码设置失败，未自动删除；需要管理员处理。'
fi
unset password
# 仅报告Linux身份创建完成；Worker准备和Web绑定留给部署后的管理流程。
printf '{"linuxUser":"%s","uid":%s,"gid":%s,"workerPrepared":false}\n' "$account" "$created_uid" "$created_gid"
CODEX_USER_HELPER
/bin/bash -n "$helper_tmp"
chown root:root "$helper_tmp" "$services_tmp" "$customers_tmp"
chmod 0700 "$helper_tmp" "$services_tmp" "$customers_tmp"
stage='创建或核验Deploy账号'
if [ "$new_user" = yes ]; then
    useradd -m -U -G '' -K HOME_MODE=0700 -d "$deploy_home" -s /bin/bash \
        -c 'Codex CLI Web Monitor deployment only' "$deploy_user"
fi

[ "$(id -u "$deploy_user")" -gt 0 ] && [ "$(id -g "$deploy_user")" -gt 0 ] || fail 'Deploy身份后置校验失败。'
[ "$(id -gn "$deploy_user")" = "$deploy_user" ] && [ "$(id -G "$deploy_user")" = "$(id -g "$deploy_user")" ] || fail 'Deploy私有组后置校验失败。'
[ "$(getent passwd "$deploy_user" | cut -d: -f6-7)" = "$deploy_home:/bin/bash" ] || fail 'Deploy HOME/Shell后置校验失败。'
[ -d "$deploy_home" ] && [ ! -L "$deploy_home" ] && [ "$(stat -c '%u:%g:%a' "$deploy_home")" = "$(id -u "$deploy_user"):$(id -g "$deploy_user"):700" ] || fail 'Deploy HOME元数据后置校验失败。'

# 只设置项目目录本身，不递归改权、不开放整个 /opt。
stage='准备发布目录'
install -d -o "$deploy_user" -g "$deploy_user" -m 0755 -- "$project_dir"
stage='发布已校验的辅助入口'
mv -f -T -- "$helper_tmp" "$helper_file"
helper_tmp=
mv -f -T -- "$services_tmp" "$services_file"
services_tmp=
mv -f -T -- "$customers_tmp" "$customers_file"
customers_tmp=
stage='原子发布sudo授权'
mv -f -T -- "$sudo_tmp" "$sudo_file"
sudo_tmp=
stage='核验已发布授权'
visudo -c >/dev/null
sudo -n -l -U "$deploy_user" /usr/bin/systemctl restart codex-web-gateway.service >/dev/null || fail '限定规则未生效，请管理员核对 sudoers 包含目录；账号/目录可能已准备。'

sudo -n -l -U "$deploy_user" "$helper_file" >/dev/null || fail '用户创建辅助程序授权未生效。'
sudo -n -l -U "$deploy_user" "$services_file" >/dev/null || fail '项目服务管理授权未生效。'

if [ "$new_user" = yes ]; then
    stage='交互设置新Deploy密码'
    echo '请交互设置 Deploy 登录密码；密码不写入脚本或日志：'
    passwd "$deploy_user"
else
    echo '已有 Deploy 账号的密码保持不变；如需设置，由 root 执行 passwd codex-web-deploy。'
fi
stage='安装独立运维 Shell'
/bin/bash -p "$shell_installer"
stage='完成'
echo 'Deploy 账号、发布目录、限定 sudo 和独立运维 Shell 已准备。'
id "$deploy_user"
echo '已有账号密码保持不变；Gateway准备、Worker、Node、站点等在部署阶段处理。'
)
