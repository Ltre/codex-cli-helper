# root 一次性初始化与 Deploy 账号准备

本入口一次准备可 SSH 登录的 `codex-web-deploy`、受限辅助程序及独立运维 Shell。账号测试通过后再进入业务部署。

## 创建或给现有账号补权

旧环境清理属于历史独立步骤，见[原记录](../../doc/acceptance/20261203-旧Deploy-auto-现场核验与临时清理脚本.md)。delete-old-deploy-user.sh仅针对当时旧状态，不用于新账号；当前清理/创建状态从[进度](../../doc/dev-progress/status.md)读取。

从当前仓库直接复制整个 `tool/create-deploy-user/` 到新服务器，保留 `customer-shell/` 子目录及原有层级。由 root 进入复制后的目录运行以下命令。

~~~sh
sh create-deploy-user.sh
~~~

可以将目录放在 `/root/create-deploy-user/`。源码及其全部父目录须由 root 管理，组和其他用户均不可写。系统须运行 systemd，并提供 Python 3.9 或更高版本。脚本在修改账号前检查配套脚本、解释器及 systemd。

现有匹配账号保留UID、HOME和密码；新账号使用Bash、私有组、HOME0700并交互设置密码。创建/校正发布目录/opt/codex-web-monitor为Deploy所有0755，仅Deploy可写。

一次安装包括固定 Gateway 启停权限、三个 root 辅助程序，以及通过 Unix Socket 访问经授权的普通客户账号的独立运维 Shell。首次运行时安装 systemd 模板，已有合规客户则补录监听。Gateway、Worker、Node 和 TLS 仍由业务发布流程准备。 [运维 Shell 用法](../customer-shell/README.md)

Gateway 随后由 SSH 发布按需调用 `prepare` 时准备。客户辅助程序创建普通 Linux 身份，Worker 准备及 Web 绑定由部署后的客户开通流程完成。 [全新 VPS 首次部署清单](../../doc/deploy/r01-build-and-deploy.md#全新-vps-首次部署清单)

## 账号检查

跨服务器使用时请同步整个本目录。创建器会从同目录安装配套的 `manage-services.sh`，并在创建账号或发布授权前拒绝缺少 sudo 政策检查、Worker 隔离或桌面禁执行配置的旧配套文件。已有账号重跑仍保留 UID、HOME 和密码。账号准备不要求业务服务存在。

服务辅助程序对Gateway和客户的完整sudo政策以明确“无授权”结论为准，兼容root查询无授权账号仍返回0的情况；不能仅按退出码0判断账号有权限。独立check中的五项拒绝查询则在完整清单查询成功的前提下识别退出1且无输出的政策拒绝。两者都是现在可检查的权限边界，不是等待业务部署的项目。

Deploy 登录后运行 `sh check-deploy-user.sh`。它检查账号、目录、受限 sudo、独立 Shell 的程序和模板，以及已登记受管客户的授权文件和已启用的监听。全新机无客户时显示 0 个 Socket。该命令只读查询，无需先启动 Gateway，也不会启动客户终端。

## 可选删除

~~~sh
sh delete-deploy-user.sh          # 只预览
sh delete-deploy-user.sh --apply  # root执行，先退出全部Deploy会话
~~~

删除入口只有这一份实现，cleanup-deploy-user.sh只是兼容旧命令。没有--identity-only等内部绕过参数。删除前检查passwd的真实HOME、固定路径/属主/链接、完整已知sudo政策和活动Deploy进程；HOME和发布目录同文件系统原子归档到root私有备份，不递归删除、不强杀。Gateway/客户身份及客户数据保留。

这是账号准备期工具。它使用同版、root 控制的完整源码目录清理独立 Shell 的受管程序、模板、tmpfiles 和空目录，清理模板后重载 systemd 配置。发现业务单元或配置、客户授权、Socket 实例或未知文件时停止。

## 创建失败后的处理

服务源码先复制到 root 私有临时文件。源码标记和语法校验与最终安装使用同一副本。三个辅助程序及 sudo 片段分别在目标目录内准备属主和权限，再原子重命名。

整个安装仍不是事务：失败会报告所在阶段，清理尚未发布的临时文件，不自动删除账号/HOME或撤销已完成步骤。先核对getent passwd codex-web-deploy、visudo -c及报错阶段对应的文件；修正原因后可重跑以补齐已知状态，不把“命令失败”理解为“系统未修改”。

如果账号已经创建，但首次密码设置尚未完成，无论在哪个阶段失败，都应由root执行passwd codex-web-deploy完成密码设置。重跑创建脚本不会自动重设已有账号密码。

简短测试步骤见[TEST-STEPS.md](TEST-STEPS.md)，只读审核提示见[REVIEW-PROMPT.md](REVIEW-PROMPT.md)。后续部署与权限分工见[部署文档](../../doc/research/deployment-permissions.md)。


## 当前配套客户清理源码

创建器现在还要求同目录manage-customers.py与Python3，按相同可信源/临时副本校验/逐文件原子发布方式安装为root:root/0700。sudo清单不扩大，Deploy经既有零参数manage-services入口请求固定customer-scan/customer-delete；不能直接读取、改写或任意执行该root文件。源文件必须整组同步，不能只复制创建器。

创建客户的密码边界与后台一致为12～256字节；创建/服务/客户清理共享受保护操作锁。现有Gateway保持nologin。准备期delete-deploy-user同步识别/移除新辅助文件；发现已部署业务仍停止，不清空客户或运行数据。

普通客户的扫描/确认/删除、阻断项和失败恢复见[客户工具说明](../manage-customer-user/README.md)。root更新辅助程序后才使用新增流程。扫描不修改账号或HOME，但会保存root私有待确认计划；真实删除不是整体事务，失败必须核对再扫描。脚本语法/模拟验证不等于真实root删除已通过。

## 新服务器与已有服务器

新服务器只需运行一次本目录的 `sh create-deploy-user.sh`。业务部署后，后台开通客户或使用受限入口登记 Worker 时，同步维护客户的独立运维 Socket。历史登记中的手工 Linux 用户会被跳过，仅按已受管的普通客户身份补录。

已有服务器升级受限程序时，从同版完整目录重跑一次 root 初始化。`worker <UID>` 刷新时，历史手工 Worker 仍按原身份更新业务配置。后台创建的合规受管客户同步运维授权，身份不一致的受管记录会报出具体问题。
