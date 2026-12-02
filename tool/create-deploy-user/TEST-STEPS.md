# 创建／删除测试步骤

先让服务器上的Codex按REVIEW-PROMPT.md只读复核，再由你决定执行。请同步本目录全部文件，不能只复制create/delete两个文件：创建会安装manage-services，删除会调用同目录cleanup。密码、SSH信息和初始化令牌不要贴到聊天或测试日志。

## 1. 先做无副作用检查

在本目录执行：

~~~sh
sh -n create-deploy-user.sh
sh -n delete-deploy-user.sh
sh -n cleanup-deploy-user.sh
sh -n check-deploy-user.sh
bash -n manage-services.sh
sh delete-deploy-user.sh
~~~

最后一条只打印清理范围，不改账号或系统。创建脚本不支持--dry-run；删除脚本仅无参数预览、--apply执行，不接受其他组合。不要为了测试输入注入字符串而执行拼接出来的Shell命令；让Codex以独立参数调用检查。

## 2. 测试现有账号原地补齐

由管理员/root执行：

~~~sh
sh create-deploy-user.sh
~~~

现有匹配Deploy保留UID/HOME/密码，只补齐授权和固定root入口；Gateway已符合则保留、缺失才建。随后以Deploy登录，在仓库根运行：

~~~sh
sh tool/create-deploy-user/check-deploy-user.sh
~~~

检查器只查询sudo政策，不实际创建客户或启动服务。Gateway服务尚未安装时SKIP是预期；完整有效sudo清单应只有项目固定命令，无ALL或任意Shell。当前阶段不用调用prepare、客户创建或证书请求；应用部署测试等你确认脚本通过并提供登录信息后继续。

## 3. 可选：测试删除后重建

原地补权不必删号。若你确实要验证删除，先退出全部Deploy登录/进程，改用管理员/root终端：

~~~sh
sh delete-deploy-user.sh
# 核对预览后才执行：
sh delete-deploy-user.sh --apply
getent passwd codex-web-deploy
getent group codex-web-deploy
~~~

删除成功时最后两个查询应找不到Deploy。HOME与发布目录先分别原子归档到/home/.codex-web-deploy-backups/及/opt/.codex-web-deploy-backups/的root私有目录，不递归删除，原内容供恢复。Gateway账号、客户账号/数据及全局状态保留。应用Gateway/Worker已安装、活动Deploy会话、未知授权或归属/链接/挂载冲突时，脚本应拒绝；不能以强杀或手工rm -rf绕过。

需要重建时由root再次运行create-deploy-user.sh，为新账号设置密码，再重新登录检查。归档内容不会自动复制回新账号，后续重新发布程序。清理不是事务，失败输出若说明已有步骤完成，请先核对现场再重试。

## 本次复核的真实范围

前一脚本快照已在目标Linux通过语法、sudoers及systemd定义检查；最后增加的delete公开入口、清理前授权校验及服务操作锁仅完成本地源码复核，按用户要求未再连接服务器。最新版仍需你按第1节校验，并实际测试创建/删除；不能把旧快照PASS当作新版实测通过。
