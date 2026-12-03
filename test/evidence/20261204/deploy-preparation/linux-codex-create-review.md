# create-deploy-user.sh 当前检测报告

报告生成时间：2026-12-03 20:06:29 UTC。

## 检测对象与前提

本次检查以用户确认的“旧 Deploy 用户已经删除，现在准备创建新的 Deploy 用户”为前提。应用尚未部署，Gateway、Worker、Node、业务单元和站点不存在属于正常准备状态。旧账号是否已在目标机删除由用户提供，本次没有连接目标机重新验证。

已阅读同目录 README.md、REVIEW-PROMPT.md、TEST-STEPS.md。根据用户要求，不追溯 AGENTS.md，不修改源脚本，不执行真实账号创建、删除或业务部署。

| 对象 | 本次检查范围 |
| --- | --- |
| create-deploy-user.sh | 主脚本完整逻辑，包括内嵌 create-user |
| manage-services.sh | 安装方式及相关输入、权限边界；不执行业务动作 |
| 删除脚本 | 不属于本报告结论的适用范围 |

检测对象的 SHA-256：

~~~text
create-deploy-user.sh
5118d9323bb73b5b324cb3df9c76a3b40d0ce5f1541d675166fc1f489f2b455b

manage-services.sh
ae2b0eed0a4897e625f25ae34bd2c641a19560913f35483712f3e3ff09dd63e3
~~~

## 当前结论

在源码包可信、按上述账号准备阶段执行的前提下，未发现创建脚本直接越界删除系统文件、递归删除业务数据，或通过用户名、密码进行 shell 注入的代码路径。主流程符合创建新 Deploy 账号和准备限定权限入口的用途。

仍有两个需要加固的边界：辅助脚本源文件的信任校验不足；安装失败时没有整体回滚，sudoers 更新也不是原子替换。它们不等同于已经发现本次新建流程必然误删系统文件，但不能忽略其触发条件和后果。

本结论属于源码审查及有限验证结果，不代表已经在目标机成功完成 root 创建，也不能推广到任意已有部署状态。

## 删除、覆盖和改权范围

### 删除操作

[退出清理，第 89 行](/root/create-deploy-user/create-deploy-user.sh:89)是主脚本唯一的显式删除操作：

~~~sh
trap 'rm -f -- "$sudo_tmp"; if [ -n "$helper_tmp" ]; then rm -f -- "$helper_tmp"; fi' 0
~~~

两个变量来自固定受保护目录内的 mktemp：

- /etc/sudoers.d/.codex-web-deploy.XXXXXX
- /opt/codex-web-provision/.create-user.XXXXXX

路径有引用并使用 --，没有通配符展开，没有递归删除参数。未发现 userdel、groupdel 或清空 HOME、发布目录的调用。

### 预期写入与权限变更

| 目标 | 预期行为与保护 |
| --- | --- |
| 系统账号数据库 | 由 useradd、passwd 按系统配置维护新账号及私有组；这是预期系统写入 |
| /home/codex-web-deploy | 新建 HOME，要求 HOME_MODE=0700；残留 HOME 或同名组存在时停止 |
| /opt/codex-web-monitor | 设置目录本身为 Deploy 所有、0755；不递归改权，不清空已有内容 |
| /opt/codex-web-provision | 创建或校正 root 管理的辅助目录 |
| create-user、manage-services | 安装为 root:root、0700；已有目标需满足类型、权限和管理标记检查 |
| /etc/sudoers.d/codex-web-deploy | 安装固定授权片段，root:root、0440；已有片段必须匹配已知政策 |

父目录的属主、写权限及相关目标的符号链接检查，能够阻止普通用户通过常见的可写父目录或符号链接替换目标。

发布目录改权是 README 明确约定的行为，不能单独认定为误改缺陷。但脚本不清理旧目录内容；仅运行创建脚本不能证明旧发布文件已经清理完成。

## 输入与 shell 注入检查

[用户名验证，第 129 行](/root/create-deploy-user/create-deploy-user.sh:129)限定 codex-user- 前缀和允许字符，不能输入路径分隔符、空白或 shell 操作符。用户名不会被用作任意路径或任意命令。

[密码验证，第 131 行](/root/create-deploy-user/create-deploy-user.sh:131)限制长度并拒绝控制字符；输入解析还拒绝 NUL、多余字段和未按要求关闭的输入。

[密码写入，第 158 行](/root/create-deploy-user/create-deploy-user.sh:158)使用固定 printf 格式，通过标准输入交给 chpasswd。密码中的命令替换、反引号和分号不会被 shell 再次解释；冒号仍在密码字段内，不会新增用户名记录。

内嵌 helper 使用带引号的 heredoc 生成，未发现 eval、动态 sh -c、动态 bash -c 或把用户输入当 shell 代码执行的逻辑。

## 需要加固的源码边界

### F-01：辅助脚本源文件的信任校验不足

性质：条件性安全风险。

位置：[源文件检查，第 31 行](/root/create-deploy-user/create-deploy-user.sh:31)，安装位于第 180 行。

现有检查只确认 manage-services.sh 是非符号链接普通文件、包含管理标记且 Bash 语法正确。没有验证源文件及其父目录的属主和写权限。注释标记和语法检查不能证明代码来源可信。

触发条件：普通用户能够修改该源文件，或通过可写父目录替换它。

可能后果：被篡改的内容被安装为 root 管理的受限入口，随后经 sudo 执行时可能运行任意 root 命令。此风险依赖源文件可被篡改的前提，并非用户名或密码输入注入。

最小加固建议：先验证源文件及父目录由 root 管理、不可由非 root 写入；再复制到 root 私有临时文件，对同一副本完成检查和安装。

### F-02：安装非事务，sudoers 替换不具备原子性

性质：可靠性和权限状态一致性风险。

位置：[安装步骤，第 178 行](/root/create-deploy-user/create-deploy-user.sh:178)，sudoers 安装位于第 181 行。

账号创建、目录改权、辅助程序安装和授权安装逐项生效。退出 trap 仅清理临时文件，没有恢复已经完成的操作。sudoers 源文件虽然提前通过 visudo 校验，但普通 install 不是同目录原子重命名。

触发条件：执行中断、I/O 错误或安装及后置校验失败。

可能后果：留下已创建账号、部分辅助入口或不完整授权状态；不能将退出失败理解为“系统未发生修改”。

最小加固建议：sudoers 在同目录临时文件中设置最终权限并校验后，采用原子重命名替换；记录各阶段结果并明确失败后的核查、恢复方式。README 已声明脚本不是事务，因此该项也属于已知使用限制，不应描述为已有自动回滚能力。

## 实际验证结果

| 检查项 | 结果 | 验证边界 |
| --- | --- | --- |
| 主脚本 sh -n | PASS | 语法检查，不执行主流程 |
| 提取完整内嵌 create-user 后 bash -n | PASS | 语法检查，不执行账号操作 |
| manage-services.sh 的 bash -n | PASS | 语法检查，不执行服务动作 |
| 密码包含命令替换、反引号、分号、变量语法和冒号 | PASS | 先前对截取的输入解析代码做隔离测试，原文保留，测试标记文件未生成 |
| 用户名包含 shell 操作符或路径穿越 | PASS | 隔离解析测试中均被拒绝 |
| 密码含 NUL、输入多余行 | PASS | 隔离解析测试中均被拒绝 |
| 临时目录的 install -d 权限行为 | PASS | 已有目录由 0700 改为 0755，内容保留 |
| 临时目录跨 UID 改权 | 未验证成功 | 测试环境返回 Invalid argument；不能据此认定目标机改权失败 |
| 临时副本 visudo -cf | NOT_RUN | 未执行该项验证 |
| 真实 Deploy 创建、密码设置及系统文件安装 | NOT_RUN | 未运行创建脚本主流程 |
| 目标机实际 sudo 权限和 SSH 登录 | NOT_RUN | 本次为源码检查 |
| Gateway、Worker、Node、站点和 TLS 部署 | NOT_RUN | 不属于当前账号准备阶段 |

隔离解析测试不等于完整 helper 的端到端验证，不能据此宣称真实 useradd 或 chpasswd 已成功。

## 适用限制

- 业务环境尚未准备不是本脚本的检查失败项。
- 本报告不要求当前创建 Gateway 或运行业务服务。
- 主脚本没有核对已存在同名 Gateway 单元的有效运行身份；若改为用于已有部署的机器，需要另行审查授权与服务执行路径。
- 没有检测到直接删除路径，不代表系统工具在执行时不会修改其正常维护的账号、日志等系统状态。
- 本次没有修改源脚本；仅保存本检测报告。

