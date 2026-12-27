# 本机构建与完整SSH部署

全新 VPS 先按[首次部署清单](../../doc/deploy/r01-build-and-deploy.md#全新-vps-首次部署清单)完成 root 一次性初始化。也可以[登录 VPS 从源码发布](../deploy/README.md)。

Windows 发布端使用 PowerShell、Node.js、npm、Go、系统 `tar.exe` 和 OpenSSH 工具。Node.js 支持 22.16.0 到 26.15.0（含两端），其中 23 系列从 23.8.0 起支持。`-NodePath` 可指定符合范围的 `node.exe`，省略时使用 `PATH` 中的 Node.js。主机密钥使用 `.local/deploy-setup/known_hosts` 与用户的 `~/.ssh/known_hosts`，也可用 `-KnownHostsFile` 指定已有可信文件。首次连接前请独立核对服务器指纹，再用 OpenSSH 保存该主机密钥。

### 选择发布 Profile

使用[配置示例](deploy-profiles.example.json)，在 `.local/deploy-setup/deploy-setup.json` 中为每台目标机填写一个 Profile 的 `deploy_ssh` 和 `api`。`api` 必须包含 `id` 为 `main` 的前台线路。如果配置保存在其他位置，可以传 `-ConfigFile`。密钥认证使用 `authentication: "key"`，相对私钥路径从配置文件所在目录计算。密码留空时由终端提示输入。

```powershell
.\tool\deploy-via-ssh\deploy.ps1 -Profile profile_SG_TEST
.\tool\deploy-via-ssh\deploy.ps1 -Profile profile_SG_PROD
```

省略 `-Profile` 时，单项配置自动选中，多项配置提示选择。发布按所选线路编译桌面 EXE，临时发布包由系统临时目录承载，密码通过标准输入交给发布客户端。

### 构建、切换与检查

脚本补齐本机构建依赖，构建并打包 Web、服务端和桌面客户端，校验 SSH 服务器密钥及 Deploy 身份，上传并核验 SHA-256，安装生产依赖，再切换版本。按需执行 `prepare`，重启后检查两个 HTTP 入口。

脚本在构建前检查目标的可信主机记录。可以直接复用项目或 Windows 用户已信任的密钥；同一主机更换端口时，脚本核对新端口返回的公钥，匹配后自动补齐端口记录。首次遇到陌生主机时，应先通过服务器管理面板等独立渠道核对主机身份。密码上传会显示传输进度及耗时，服务器会逐阶段显示运行时检查、生产依赖安装、服务准备和健康检查的进度。

服务定义比较以本次`tool/create-deploy-user/manage-services.sh`中实际的五个固定systemd模板和tmpfiles模板为准，该源码随包提供比较依据，不以root执行或替换服务器受保护helper。定义与现场一致、配置及运行目录齐全时，不调用prepare、不重写systemd；定义变化、文件缺失或首次部署确有准备缺项时，才调用已有受限helper，并复查结果。普通业务代码更新不意味着需要重写服务定义。

若本次版本修改了服务定义或受限辅助程序，VPS 管理员应在 SSH 发布前按[初始化说明](../create-deploy-user/README.md)核对并更新安装内容。Deploy 预检核对安装元数据和授权。服务定义仍会在切换后的 `prepare` 阶段复查，届时发现不兼容会中止发布并保留上一个版本。

已有与本次源码对应的 Web 和服务端构建时可以加 `-SkipBuild`，EXE 仍按所选线路编译。首次发布用默认构建流程。服务器端脚本 `deploy-release.sh` 在私有发布暂存目录内执行，由本机 SSH 发布和 VPS 源码发布共用。

SSH 发布使用固定的 `/opt/codex-web-monitor/` 和 Deploy 身份。服务端预检在安装生产依赖和停止业务前核对三个受限程序、sudo 政策、独立运维 Shell 及受管客户 Socket。Shell 缺失或版本过旧时，由管理员使用[账号准备入口](../create-deploy-user/README.md)从同版完整目录更新一次。

VPS 使用 `/opt/codex-web-monitor/runtime/bin/node`，版本范围与 Windows 发布端一致。首次发布若私有运行时不存在，Linux x86_64 会自动下载并校验 Node.js 22.23.5。已有兼容的私有运行时继续使用，其他架构需先准备对应架构的私有 Node.js 和 npm。

构建和暂存依赖安装失败时继续运行现有版本。切换、prepare 或启动失败时保留阶段输出和 `.deploy-发布ID/previous`。双入口健康检查通过后给发布目录打标，保留最近两个成功发布形成的回退点。仅清理更早、通过归属和活动引用检查的已标记目录。数据库、客户 HOME 和 TOTP 状态由各自的运行目录保存。

Windows SSH 发布为所选 Profile 生成 `dist/desktop/<Profile>/CodexCH.exe` 及其签名清单。上传包使用同一次构建的 EXE，服务端先核对 SHA-256 再切换版本。用户从前台 `/desktop-download` 下载，可将页面编译号与桌面标题栏「？」核对。也可用[桌面构建入口](../build-desktop/build.ps1)单独编译。Linux 源码发布沿用已有的桌面包、清单和 Profile。

每个 Profile 的更新签名密钥由 Windows 发布账号以 DPAPI 保护，存于本地部署配置旁的 `desktop-update-<Profile>.dpapi`。后续发布使用同一发布账号及密钥，客户端才能验证自动更新。密钥留在本地，服务器收到的是 EXE 和签名清单。迁移发布机或更换密钥时，用户需先安装新版 `CodexCH.exe`。

升级前的历史目录使用 `prune-releases.py --legacy-preview` 核对候选和清单哈希，确认后以 `--legacy-apply <清单哈希>` 清理。操作使用同一发布锁，清单变化时重新核对。两套命令均由 Deploy 在服务器调用当前发布目录中随包提供的脚本。

部署入口不接受`-Action`，不需要选择prepare、停止、重启或查看日志。单独运维使用[一次SSH管理脚本](../manage-service-via-ssh-tunnel/README.md)；已登录服务器则使用[服务器管理脚本](../manage-service/README.md)。

发布通过短时 SSH 连接完成，不建立 Web 预览隧道。浏览器预览另用[前后台隧道](../localtest-via-ssh-tunnel/README.md)。

### 发布验收

各服务器的 Nginx 和公网接入由用户管理。排查或验收时，以该机现有的域名、反代和 TLS 终止位置为准。SSH 应用发布只做应用部署及只读验收，修改或重载 Nginx 需该台服务器的明确授权。

脚本会检查回环前后台身份、相同构建版本、前台 HTML、Service Worker、PWA 清单、入口 JS/CSS 及独立运维 Shell。空白机器在首个客户开通前应报告 0 个运维 Socket。

公网入口接通后，在仓库根运行以下命令。两个 HTTPS 地址分别对应 3210 和 3211。命令同时检查前台 JS/CSS 的 gzip 与 identity 响应。

```powershell
node .\tool\deploy-via-ssh\verify-web-release.mjs <发布ID> <Profile> https://frontend.example.com/ https://admin.example.com/
```

[公网 HTTPS 接入要求](../../doc/deploy/Nginx前后台接入与静态资源压缩.md)
