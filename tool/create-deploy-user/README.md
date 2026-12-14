# root 一次性初始化与 Deploy 账号准备

当前先准备可SSH登录和发布程序的codex-web-deploy账号。账号测试通过后才进入实际部署；本工具不要求Gateway/Worker/Node/站点已存在，不查询或启动业务服务。

## 创建或给现有账号补权

旧环境清理属于历史独立步骤，见[原记录](../../doc/acceptance/20261203-旧Deploy-auto-现场核验与临时清理脚本.md)。delete-old-deploy-user.sh仅针对当时旧状态，不用于新账号；当前清理/创建状态从[进度](../../doc/dev-progress/status.md)读取。

由管理员/root在本目录执行：

~~~sh
sh create-deploy-user.sh
~~~

从同一个已审核版本取得本目录的完整副本，在 root 控制的目录（如 `/root/create-deploy-user/`）执行。主脚本及同目录的 `manage-services.sh`、`manage-customers.py` 都必须存在。三个源文件及其全部父目录须为 root 所有，组和其他用户都无写权限。源文件须为普通文件。

现有匹配账号保留UID、HOME和密码；新账号使用Bash、私有组、HOME0700并交互设置密码。创建/校正发布目录/opt/codex-web-monitor为Deploy所有0755，仅Deploy可写。

一次安装的权限是：固定Gateway start/stop/restart，以及root维护的create-user/manage-services两个无命令行参数的受限入口。不加入root/sudo/docker组，不给任意Shell、useradd或systemctl权限。安装入口只是准备授权，不执行其中的服务/Worker/TLS操作。辅助程序root:root0700，Deploy不能改写或直接读取；可审查本目录源码。

Gateway 随后由 SSH 发布按需调用 `prepare` 时准备。客户辅助程序只创建普通 Linux 身份，Worker 准备及 Web 绑定由部署后的客户开通流程完成。[全新 VPS 首次部署清单](../../doc/r01-build-and-deploy.md#全新-vps-首次部署清单)

## 账号检查

跨服务器使用时请同步整个本目录。创建器会从同目录安装配套的 `manage-services.sh`，并在创建账号或发布授权前拒绝缺少 sudo 政策检查、Worker 隔离或桌面禁执行配置的旧配套文件。已有账号重跑仍保留 UID、HOME 和密码。账号准备不要求业务服务存在。

服务辅助程序对Gateway和客户的完整sudo政策以明确“无授权”结论为准，兼容root查询无授权账号仍返回0的情况；不能仅按退出码0判断账号有权限。独立check中的五项拒绝查询则在完整清单查询成功的前提下识别退出1且无输出的政策拒绝。两者都是现在可检查的权限边界，不是等待业务部署的项目。

Deploy登录后运行check-deploy-user.sh。它只核对账号、目录和sudo清单，所有sudo都带-l；不要求Gateway已存在，不检查服务加载、Worker、构建或HTTPS。不能读取root-only辅助程序内容是预期权限。

## 可选删除

~~~sh
sh delete-deploy-user.sh          # 只预览
sh delete-deploy-user.sh --apply  # root执行，先退出全部Deploy会话
~~~

删除入口只有这一份实现，cleanup-deploy-user.sh只是兼容旧命令。没有--identity-only等内部绕过参数。删除前检查passwd的真实HOME、固定路径/属主/链接、完整已知sudo政策和活动Deploy进程；HOME和发布目录同文件系统原子归档到root私有备份，不递归删除、不强杀。Gateway/客户身份及客户数据保留。

这是账号准备期工具，不承担已部署系统卸载。若发现业务单元文件或部署配置，停止交给部署阶段处理，不查询/启停服务。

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

新服务器按本目录的最新版完整包执行一次 root 初始化。创建器会安装包含显式 HOME 掩蔽和桌面 `noexec` 配置的 Worker 生成器。后续部署由 Deploy 执行。后台开通客户或用受限命令登记 Worker 时，会按同一模板创建桌面目录并生成服务配置。新服务器无需另跑旧版辅助程序的更新命令。

已安装旧生成器的服务器，升级时由管理员更新一次 `/opt/codex-web-provision/manage-services`。若这次变更只涉及已经登记的 Worker 的实例配置，用受限的 `worker <UID>` 命令刷新对应实例并按需重启。正常发布检测到全局服务模板变化时，会准备新定义并刷新已有 Worker。
