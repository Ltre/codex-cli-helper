# 本机构建与完整SSH部署

全新 VPS 先按[首次部署清单](../../doc/r01-build-and-deploy.md#全新-vps-首次部署清单)完成 root 一次性初始化和 Deploy 登录检查，再从 Windows 运行本目录的 SSH 发布入口。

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

若本次版本修改了服务定义或受限辅助程序，VPS 管理员应在 SSH 发布前按[初始化说明](../create-deploy-user/README.md)核对并更新安装内容。Deploy 预检核对安装元数据和授权。服务定义仍会在切换后的 `prepare` 阶段复查，届时发现不兼容会中止发布并保留上一个版本。

已有本次构建且只需发布时可加`-SkipBuild`。服务器端脚本`deploy-release.sh`由本机入口放入本次暂存目录执行，不是任意目录的通用执行器。

SSH 发布使用固定的 `/opt/codex-web-monitor/` 和 Deploy 身份。服务端发布预检在安装生产依赖和停止服务前校验三份受限辅助程序的路径、文件类型、属主和权限，以及 `create-user`、`manage-services` 的受限 sudo 政策。root 初装由[账号准备入口](../create-deploy-user/README.md)单独执行。

首次发布若项目runtime不存在，自动下载并校验已验证的Linux x86_64 Node22.23.5到项目私有runtime；已有Node22继续使用，不覆盖系统Node或未知的部分安装目录。其他架构须先提供兼容的私有Node22。缺少基础下载工具会明确停止，不擅自安装系统软件。

构建和暂存依赖安装失败时继续运行现有版本。切换、prepare 或启动失败时保留阶段输出和 `.deploy-发布ID/previous`。双入口健康检查通过后给发布目录打标，保留最近两个成功发布形成的回退点。仅清理更早、通过归属和活动引用检查的已标记目录。数据库、客户 HOME 和 TOTP 状态由各自的运行目录保存。

首次完整发布须先通过[桌面构建入口](../build-desktop/build.ps1)生成 `dist/desktop/CodexDesktop.exe`。后续发布包缺少 EXE 时可沿用服务器上的既有 EXE。两处都没有可用 EXE 时，发布预检会停止。下载入口为客户前台的 `/desktop-download`。

升级前的历史目录使用 `prune-releases.py --legacy-preview` 核对候选和清单哈希，确认后以 `--legacy-apply <清单哈希>` 清理。操作使用同一发布锁，清单变化时重新核对。两套命令均由 Deploy 在服务器调用当前发布目录中随包提供的脚本。

部署入口不接受`-Action`，不需要选择prepare、停止、重启或查看日志。单独运维使用[一次SSH管理脚本](../manage-service-via-ssh-tunnel/README.md)；已登录服务器则使用[服务器管理脚本](../manage-service/README.md)。

`-ConnectionFile`可指定另一份私有连接配置。密码按原生SSH/SCP提示交互输入，或使用已有SSH Agent/密钥；不把密码放入命令行或脚本。部署会产生几次短时认证连接，结束自动退出，不建立HTTP预览隧道。浏览器预览另用[localtest前台隧道](../localtest-via-ssh-tunnel/README.md)。
