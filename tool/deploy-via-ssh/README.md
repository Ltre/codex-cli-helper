# 本机构建与完整SSH部署

全新 VPS 先按[首次部署清单](../../doc/r01-build-and-deploy.md#全新-vps-首次部署清单)完成 root 一次性初始化。也可以[登录 VPS 从源码发布](../deploy/README.md)。

Windows 发布端使用 PowerShell、Node.js、npm、Go、系统 `tar.exe` 和 OpenSSH 工具。Node.js 支持 22.16.0 到 26.15.0（含两端），其中 23 系列从 23.8.0 起支持。`-NodePath` 可指定符合范围的 `node.exe`，省略时使用 `PATH` 中的 Node.js。新发布方式使用用户的 `~/.ssh/known_hosts` 或 `-KnownHostsFile` 指定的文件。首次连接前请独立核对服务器指纹，再用 OpenSSH 保存该主机密钥。

### 按提示发布

在项目根运行，填入 IP 或域名、SSH 端口、认证方式、桌面客户端主线路及其他线路。登录账号固定为 `codex-web-deploy`。选择密码认证会安全提示输入密码，选择密钥认证则填写 OpenSSH 私钥路径。

```powershell
.\tool\deploy-via-ssh\deploy.ps1
```

### 按 profile 发布

将[配置示例](deploy-profiles.example.json)复制到仓库外，再填入各服务器的 `deploy_ssh` 和 `api`。`api` 至少提供 `id` 为 `main` 的线路，每条线路有 `id`、`name` 和 `api` 三项。密码配置留空时会提示输入。密钥认证填写 `authentication: "key"`，相对私钥路径以配置文件目录为基准。

```powershell
.\tool\deploy-via-ssh\deploy.ps1 -ConfigFile 'D:\Deploy\codexch.json' -Profile profile_TOKYO
```

省略 `-Profile` 时自动选中唯一配置，有多套时提示选择。密码经进程标准输入交给发布客户端，配置文件和私钥不进发布包。两种新方式都在本次发布时按各自线路编译桌面 EXE，临时发布包使用系统临时目录，无需预置 `.local`。

测试环境和正式环境各自使用独立 profile。每次执行前选择目标环境对应的配置；真实主机、端口、认证及接口线路只保存在本地配置中。

### 构建、切换与检查

脚本补齐本机构建依赖，构建并打包 Web、服务端和桌面客户端，校验 SSH 服务器密钥及 Deploy 身份，上传并核验 SHA-256，安装生产依赖，再切换版本。按需执行 `prepare`，重启后检查两个 HTTP 入口。

按提示或 profile 发布时，脚本在构建前检查本机是否已有目标主机和端口的可信记录。首次发布前，通过服务器管理面板等独立渠道核对指纹，然后用 `ssh -p <端口> -l codex-web-deploy <主机>` 保存密钥。非默认端口需要单独记录。实际连接仍会验证服务器密钥。通过密码上传时会显示传输进度及耗时，服务器会逐阶段显示运行时检查、生产依赖安装、服务准备和健康检查的进度。

服务定义比较以本次`tool/create-deploy-user/manage-services.sh`中实际的五个固定systemd模板和tmpfiles模板为准，该源码随包提供比较依据，不以root执行或替换服务器受保护helper。定义与现场一致、配置及运行目录齐全时，不调用prepare、不重写systemd；定义变化、文件缺失或首次部署确有准备缺项时，才调用已有受限helper，并复查结果。普通业务代码更新不意味着需要重写服务定义。

若本次版本修改了服务定义或受限辅助程序，VPS 管理员应在 SSH 发布前按[初始化说明](../create-deploy-user/README.md)核对并更新安装内容。Deploy 预检核对安装元数据和授权。服务定义仍会在切换后的 `prepare` 阶段复查，届时发现不兼容会中止发布并保留上一个版本。

已有本次 Web 和服务端构建时可以加 `-SkipBuild`。按提示或 profile 发布时，EXE 仍按所选线路编译。已有旧版连接文件的部署可以继续用 `-ConnectionFile`，沿用之前准备的桌面 EXE 和主机密钥设置。服务器端脚本 `deploy-release.sh` 在私有发布暂存目录内执行，并由本机 SSH 发布和 VPS 源码发布共用。

SSH 发布使用固定的 `/opt/codex-web-monitor/` 和 Deploy 身份。服务端发布预检在安装生产依赖和停止服务前校验三份受限辅助程序的路径、文件类型、属主和权限，以及 `create-user`、`manage-services` 的受限 sudo 政策。root 初装由[账号准备入口](../create-deploy-user/README.md)单独执行。

VPS 使用 `/opt/codex-web-monitor/runtime/bin/node`，版本范围与 Windows 发布端一致。首次发布若私有运行时不存在，Linux x86_64 会自动下载并校验 Node.js 22.23.5。已有兼容的私有运行时继续使用，其他架构需先准备对应架构的私有 Node.js 和 npm。

构建和暂存依赖安装失败时继续运行现有版本。切换、prepare 或启动失败时保留阶段输出和 `.deploy-发布ID/previous`。双入口健康检查通过后给发布目录打标，保留最近两个成功发布形成的回退点。仅清理更早、通过归属和活动引用检查的已标记目录。数据库、客户 HOME 和 TOTP 状态由各自的运行目录保存。

首次 Windows SSH 发布需要提供桌面 EXE。旧版 `-ConnectionFile` 模式可通过[桌面构建入口](../build-desktop/build.ps1)预先生成 `dist/desktop/CodexDesktop.exe`，已有发布也可沿用服务器上的 EXE。客户端在前台 `/desktop-download` 下载。

升级前的历史目录使用 `prune-releases.py --legacy-preview` 核对候选和清单哈希，确认后以 `--legacy-apply <清单哈希>` 清理。操作使用同一发布锁，清单变化时重新核对。两套命令均由 Deploy 在服务器调用当前发布目录中随包提供的脚本。

部署入口不接受`-Action`，不需要选择prepare、停止、重启或查看日志。单独运维使用[一次SSH管理脚本](../manage-service-via-ssh-tunnel/README.md)；已登录服务器则使用[服务器管理脚本](../manage-service/README.md)。

`-ConnectionFile`可指定另一份私有连接配置。密码按原生SSH/SCP提示交互输入，或使用已有SSH Agent/密钥；不把密码放入命令行或脚本。部署会产生几次短时认证连接，结束自动退出，不建立HTTP预览隧道。浏览器预览另用[localtest前台隧道](../localtest-via-ssh-tunnel/README.md)。
