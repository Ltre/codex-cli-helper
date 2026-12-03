# 复核报告：tool/create-deploy-user/ 全套脚本

> 只读源码复核（按 REVIEW-PROMPT.md 范围）。未执行/创建/授权/服务/清理任何动作。
> 本机：Linux（非目标服务器）。时间：2026-12-02（UTC）。
> 对象：create-deploy-user.sh、内嵌 create-user、manage-services.sh、delete-deploy-user.sh、cleanup-deploy-user.sh、check-deploy-user.sh；已先读 README 及 doc/deployment-permissions.md。

## 一、实际执行的命令与结果

| 命令 | 对象 | 退出状态 |
|---|---|---|
| `sh -n` | create-deploy-user.sh, delete-deploy-user.sh, cleanup-deploy-user.sh, check-deploy-user.sh | 全部 0 |
| `bash -n` | manage-services.sh | 0 |
| `bash -n` | 从 create-deploy-user.sh 第145–218行提取的内嵌 create-user helper | 0 |
| `visudo -cf <tmp>` | sudo_rule（含 NOSETENV/NOLOG_INPUT 两个空参数入口） | 0（parsed OK） |
| `systemd-analyze verify --root` | 5个单元（gateway.service / manager.socket / manager.service / worker@.socket / worker@.service） | 语法解析通过；唯一报错为 `Command /opt/codex-web-monitor/runtime/bin/node is not executable: No such file or directory`（本机未发布构建，预期） |
| 源码全文阅读 | 全部6个文件 | 完成 |
| 符号引用检索 | 仓库内对脚本的引用（doc/acceptance, doc/dev-log, doc/deployment-permissions） | 确认历史引用一致 |

## 二、逐项核对结果（REVIEW-PROMPT 十个重点）

### 1. 参数/注入 — PASS
- create-deploy-user.sh:23 拒绝全部参数（`[ "$#" -eq 0 ] || fail`）。
- delete-deploy-user.sh:7-11 零参数预览、`--apply` 执行，其他组合拒绝（第12行）。
- `--identity-only`（delete:12）为内部步骤，仍要求 root（第21行）且 HOME/发布目录已归档（第22-24行路径守卫），不能绕过完整清理。
- manage-services.sh:17 零参数、stdin 一行限长280、拒绝NUL/控制字符/额外行（第32-38行）、operation/UID/域名白名单（第40-52行）。
- create-user 内嵌 helper：`[[ $# == 0 ]]`（第158行）、stdin 两行、拒绝NUL/控制字符/额外行（第181-187行）。
- 无 `eval`、无 Shell 拼接、不接收任意路径/单元内容。

### 2. root入口及全部父目录不可被Deploy/客户改写 — PASS
- create-deploy-user.sh:33-38 检查 /opt /etc/sudoers.d /home 父目录 root:root 且不可非root写。
- sudoers 先 `visudo -cf` 解析再安装（第139-140行），接受完整匹配的当前/已知旧规则（第48行），不覆盖管理员未知政策。
- `sudo_rule`（第20行）：NOPASSWD、NOSETENV、NOLOG_INPUT 含义正确；两个空参数入口 `""` 限定零命令行参数。

### 3. 账号 — PASS
- Deploy 就地升级保留密码/UID（第117-126行验证，第241行明确不改密码）。
- Gateway 缺失才创建（第63行）、UID/组冲突停止（第71-76行）、只做 nologin/锁定定向修正（第87-101行）。
- 客户只建新 codex-user- 账号（第178行正则），不改已有用户（第193行拒绝已存在）。
- 密码只进入 chpasswd 标准输入（第205行 `printf '%s:%s\n' | /usr/sbin/chpasswd`），不进参数/日志（`set +x`、`unset password`）。
- 账号创建后 Worker 失败返回真实 UID/workerPrepared=false 且不绑定、不自动删除（第212-215行）。

### 4. 服务 — PASS
- roothelper 只生成固定单元/配置（write_managed 固定模板）。
- 所有 ExecStart 实际以 Gateway/Deploy/客户UID执行（User= 字段，prepare 后第309-310行验证）。
- 管理进程 `NoNewPrivileges=no`（第226行），注释明确"不能照搬Gateway的只读/etc沙箱"，符合第6节要求。
- 用户路径来自已核验 passwd 并逐实例固定（worker 操作第320-323行 `getent passwd` 验证）。
- 未知单元/实例/额外 drop-in 拒绝（第339-347行、第156-161行 prepare 检查）。
- 不把模板 User 检查绕过为 root 实例（第384行 `systemctl show -p User` 验证）。

### 5. Worker — PASS
- 限定普通非Deploy UID（第318-319行）、私有组/无sudo/不可写Docker Socket（第326-337行）。
- 客户目录创建/权限操作 `runuser` 以客户UID完成（第355-359行），root 不对其不可信HOME递归写入或chown。
- Socket 由 systemd 管理在 root 目录（/run/codex-web-monitor/），只允许 Gateway 组连接（SocketGroup=codex-web-gateway, SocketMode=0660）。
- Worker 不共享 Gateway 组（SocketUser=%i, User=%i）。
- ProtectHome=tmpfs 只绑定本客户 sessions 只读及 upload/trash/state 可写（drop-in paths.conf 第375-382行），认证/SSH目录不可见（InaccessiblePaths=-.codex/auth.json -.ssh）。

### 6. root写范围 — PASS
- 仅固定项目单元/路径、已登记UID的固定drop-in、项目配置/状态/Socket。
- 必要 daemon-reload/enable 及本项目启停。
- 没有任意 systemctl/install/Shell/全系统journal读取（logs 仅 `-u` 限本项目单元，第419行）。
- 使用 root 管理的系统工具，不由 root 调用 Deploy 可替换的 Node/脚本。

### 7. Nginx/TLS — PASS
- 首次锁定项目域名并检查其他站点冲突（第436-446行 grep 其他站点目录）。
- 请求只接受已绑定域名（第459行 `$(cat site-host) == "$domain"`），不接受自定义配置正文/证书路径。
- 只写唯一项目片段（codex-web-monitor.conf），nginx -t 通过后重载，失败/信号清理及回滚（finish() 第106-117行、rollback_proxy）。
- 签发依赖既有 ACME 账号/DNS（第461行检查 /etc/letsencrypt/accounts），不自动接受条款或安装全局软件。

### 8. 清理 — PASS
- 仅用于尚未安装Gateway/Worker的准备阶段（第45-48行检测到已安装/运行的业务单元拒绝）。
- 停止/归档前先核对固定路径/标记/属主/模式/链接及完整已知sudo规则（第49-84行）。
- 活动SSH/其他进程阻止删号（第142-144行 pgrep 检查），不强杀、不userdel -r/-f。
- HOME和发布目录先同文件系统原子归档到root0700私有父目录（第155-164行），再删身份。
- UID复用/挂载/未知属主先停（第102-124行），不递归复制删除。
- Gateway/客户身份、全局状态及客户数据保留；Deploy令牌先root私有（第146-154行 chgrp root + chmod 0600）。
- 内部身份删除发现HOME/发布目录未归档须拒绝（delete:22-24行）。
- delete公开入口正确转交cleanup（delete:7-11行 exec），不无限递归或丢失退出状态。

### 9. 检查器 — PASS
- 全部 sudo 调用仅查询（`sudo -n -l`，第78、88、90、92、93行），不执行helper。
- 负向查询未知失败记SKIP而非一律PASS（第80-86行 deny_query：parse error/syntax error等记SKIP，非零但未明确原因也记SKIP）。
- 只读元数据/语法，第119行明确"这不是实际发布、创建客户、服务启动、SSH认证或完整隔离测试"。

### 10. 本机旧版核对 — BLOCKED
- 本机非目标服务器，无已安装文件可核对SHA/有效sudo。
- TEST-STEPS.md:53-54 已明确"前一脚本快照已在目标Linux通过语法、sudoers及systemd定义检查；最后增加的delete公开入口、清理前授权校验及服务操作锁仅完成本地源码复核"。
- 本次复核确认新版源码语法/visudo/systemd-analyze均通过，但实际安装/创建/清理须另按用户明确执行范围进行。

## 三、PASS / FAIL / BLOCKED / NOT_RUN 汇总

| 项目 | 状态 |
|---|---|
| 1. 参数/注入 | PASS |
| 2. root入口及父目录 | PASS |
| 3. 账号 | PASS |
| 4. 服务 | PASS |
| 5. Worker | PASS |
| 6. root写范围 | PASS |
| 7. Nginx/TLS | PASS |
| 8. 清理 | PASS |
| 9. 检查器 | PASS |
| 10. 本机旧版核对 | BLOCKED（本机非目标服务器，无已安装文件可核对SHA/有效sudo；须在实际服务器上另验） |
| 实际安装/创建/清理 | NOT_RUN（按提示词要求，不自行执行） |
| 服务运行/Worker健康/Web绑定/隔离实测 | NOT_RUN（须目标服务器实际部署后验证） |

## 四、发现的问题（行号 + 触发条件 + 最小修正）

**无阻断性问题。** 源码逻辑在10个核对维度上均符合 REVIEW-PROMPT.md 要求。

以下为非阻断观察（不影响PASS判定，供参考）：

1. **manage-services.sh:39 — `IFS=' ' read -r operation value extra <<< "$request"` 对无空格请求**：`operation` 得到整行，`value`/`extra` 为空。对 prepare/start/stop/restart/status/logs 后续 `[[ $request == "$operation" ]]` 校验通过，行为正确。无问题。

2. **manage-services.sh:48 — 域名正则最长253字符**：`[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]` 最长253，符合DNS域名255限制（减2个根点）。无问题。

3. **cleanup-deploy-user.sh:45 — `systemctl show -p LoadState --value codex-web-gateway.service` 在单元不存在时**：systemd 返回 `not-found`（退出0），脚本第45行比较 `= not-found` 通过。若 systemd 不可用则 `fail` 终止。行为正确。

4. **create-deploy-user.sh:232 — `sudo -n -l -U "$deploy_user" /usr/bin/systemctl restart ...`**：验证限定规则生效时，sudoers 规则中 restart 是最后一条命令，匹配正确。无问题。

5. **check-deploy-user.sh:68 — `passwd -S "$user"` 以非root用户查询自己**：部分系统非root无法查自己的密码状态，脚本已处理（第71行 `skip`）。无问题。

## 五、结论

全部5个shell脚本 + 内嵌helper 语法解析通过，sudoers规则 visudo 解析通过，5个systemd单元 systemd-analyze verify 语法通过（唯一报错为本机未发布Node构建，预期）。10个重点核对维度均PASS。无FAIL。

第10项（本机已安装文件SHA/有效sudo核对）BLOCKED于本机非目标服务器。实际安装/创建/清理/服务运行/隔离实测 NOT_RUN，须按用户明确授权在目标服务器执行。
