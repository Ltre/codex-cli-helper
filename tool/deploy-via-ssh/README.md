# 本机构建与完整SSH部署

Windows个人电脑使用Node22、npm、OpenSSH的ssh/scp及系统tar。优先使用项目已有的`.local/node22/node_modules/node-win-x64/bin/node.exe`，否则检查系统Node；可用`-NodePath`指定Node22可执行文件，构建后恢复原PATH，不修改全局Node。读取项目私有SSH配置，严格主机密钥规则复用[共用配置函数](../ssh-connection.ps1)。

在项目根运行，默认完成整个部署流程：

```powershell
.\tool\deploy-via-ssh\deploy.ps1
```

也可进入本目录直接执行：

```powershell
.\deploy.ps1
```

无参数即完成部署：补齐缺少的本机构建依赖 → 构建 → 打包dist/server、dist/web、生产依赖清单和必要部署文件 → SSH检查Deploy身份及发布目录 → SCP上传 → SHA核验 → 暂存目录安装生产依赖 → 比较服务定义及准备条件 → 发布 → 必要时prepare → 重启、显示服务状态并检查两个HTTP入口。不会上传问答、`.local`、SSH配置、客户文件、数据库或真实TOTP密钥。

服务定义比较以本次`tool/create-deploy-user/manage-services.sh`中实际的五个固定systemd模板和tmpfiles模板为准，该源码随包提供比较依据，不以root执行或替换服务器受保护helper。定义与现场一致、配置及运行目录齐全时，不调用prepare、不重写systemd；定义变化、文件缺失或首次部署确有准备缺项时，才调用已有受限helper，并复查结果。普通业务代码更新不意味着需要重写服务定义。

如果现有root helper无法生成本次所需的新定义，会明确停止并报告版本不兼容，不能靠Deploy覆盖root程序绕过权限。此限制不影响当前版本的普通代码发布。

已有本次构建且只需发布时可加`-SkipBuild`。服务器端脚本`deploy-release.sh`由本机入口放入本次暂存目录执行，不是任意目录的通用执行器。

发布目录沿用本项目已约定的`/opt/codex-web-monitor/`，服务定义和受限授权也固定到该位置，不提供绕过授权的任意目录/命令参数。目录须已由Deploy创建脚本准备、Deploy所有且可写；账号和root受限helper的一次安装仍见[账号准备](../create-deploy-user/README.md)。不以部署脚本代替root初装，不扩大sudo或修改防火墙。

首次发布若项目runtime不存在，自动下载并校验已验证的Linux x86_64 Node22.23.5到项目私有runtime；已有Node22继续使用，不覆盖系统Node或未知的部分安装目录。其他架构须先提供兼容的私有Node22。缺少基础下载工具会明确停止，不擅自安装系统软件。

构建和暂存依赖安装失败时不会切换已运行版本；发布前会按需停旧服务，切换不是整机事务。若切换/prepare/启动失败，保留阶段输出及本次`.deploy-发布ID/previous`中的上个版本，停止并核对现场，不宣称自动回滚。旧版本备份不自动删除；目录仅包含本次发布资料，数据库、客户HOME及TOTP状态不搬动。完整成功后仅清理本次上传包，本机包也会清理。

部署入口不接受`-Action`，不需要选择prepare、停止、重启或查看日志。单独运维使用[一次SSH管理脚本](../manage-service-via-ssh-tunnel/README.md)；已登录服务器则使用[服务器管理脚本](../manage-service/README.md)。

`-ConnectionFile`可指定另一份私有连接配置。密码按原生SSH/SCP提示交互输入，或使用已有SSH Agent/密钥；不把密码放入命令行或脚本。部署会产生几次短时认证连接，结束自动退出，不建立HTTP预览隧道。浏览器预览另用[localtest前台隧道](../localtest-via-ssh-tunnel/README.md)。
