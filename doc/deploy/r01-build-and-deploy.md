# R01构建、部署与SSH预览

运行资源和验收状态见 [status 检查点](../dev-progress/status.md)。

## 构建与发布

Windows 发布端和 VPS 私有运行时都支持从 Node.js 22.16.0 到 26.15.0 的正式版本，其中 23 系列从 23.8.0 起支持，以提供项目使用的 SQLite 备份接口。源码和发布目录分开，Linux 现场开发按[接续说明与通用提示词](../linux-development-handoff.md)。标准源码环境运行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run build`，构建输出 `dist/server` 及 `dist/web`。生产依赖按锁文件以 `npm ci --omit=dev` 安装，VPS 运行时位于 `/opt/codex-web-monitor/runtime`。

qrcode是前端构建依赖，浏览器本地生成二维码，不调用外部服务。当前保留Node SQLite实验性提示与前端大chunk警告，不把它们当性能验收通过。

本机入口完成构建、校验上传、生产依赖安装、按需准备 systemd 和发布验收。使用对应的 Profile 生成 PWA 与 Windows 桌面产物。详见 [Windows SSH 发布](../../tool/deploy-via-ssh/README.md)。

## 全新 VPS 首次部署清单

1. **系统前置｜服务器管理员。** 准备由 systemd 管理的 Linux、SSH/SFTP、sudo、Bash、系统 Python 3.9 或以上、OpenSSL、GNU 基础命令及 `flock`。Linux x86_64 自动下载项目私有 Node 时还需 `curl`、`tar`、`xz`、CA 证书和可访问的 Node/npm 下载源。其他架构先提供兼容的项目私有 Node.js 和 npm。确认回环端口 3210、3211 可用。
2. **root 一次性初始化｜VPS root。** 直接从当前仓库复制完整的 `tool/create-deploy-user/` 到新机的 root 目录（如 `/root/create-deploy-user/`），保留 `customer-shell/` 子目录及原有层级。确认源码及所有父目录都由 root 管理，组和其他用户均不可写。进入该目录运行 `sh create-deploy-user.sh`，首次创建账号时按提示设置密码。这个入口安装 Deploy、发布目录、受限 sudo、三个受限程序以及独立 Shell 客户端、守护程序、授权目录、tmpfiles 和 `codexch-customer-shelld@.socket`／`.service` 模板，最后校验安装。初次无客户时报告 0 个 Socket。主机若只允许密钥认证，按该机的 SSH 策略给 Deploy 配置公钥，并选择 `authentication: "key"`。Deploy 登录后可用同版 `sh check-deploy-user.sh` 复核。
3. **发布｜选择 Windows SSH 或 VPS 源码入口。** 在本地 `.local/deploy-setup/deploy-setup.json` 添加新 Profile，填 SSH 地址、端口、认证方式及带 `id: "main"` 的前台根地址。通过独立渠道确认新机 SSH 主机密钥，可信记录使用 `.local/deploy-setup/known_hosts`。从仓库根运行 `.\tool\deploy-via-ssh\deploy.ps1 -Profile <名称>`。首次发布正常构建，EXE 使用该 Profile。也可以由 Deploy 在服务器源码目录运行 `sh tool/deploy/deploy.sh`，发布 Web 与后端。 [Windows SSH 发布](../../tool/deploy-via-ssh/README.md) · [VPS 源码发布](../../tool/deploy/README.md)
4. **服务准备（`prepare`）｜由 SSH 发布按需触发。** 首次发布就会调用已安装的受限入口，准备 `codex-web-gateway`、systemd 定义、Gateway 配置、状态目录及管理 Socket，然后启动并验证两路 Gateway。标准流程无需先单独运行 `create-gateway-user.sh`，也无需照搬旧 VPS 的任何 Worker UID。
5. **管理员首次绑定与客户开通｜管理后台。** 通过[本机 SSH 预览隧道](../../tool/localtest-via-ssh-tunnel/README.md)访问后台并绑定管理员 TOTP。建立 Web 客户和普通 Linux 环境后，依次确认 Worker 就绪、Web 绑定和客户 Codex 登录。以 Deploy 运行 `codexch-customer-shell <客户Linux用户名> -- id` 核对 UID，再开启交互终端验证 PTY，最后复核真实会话及桌面上传与下载。
6. **HTTPS 接入｜服务器管理员。** 按实际入口配置前后台代理，分别连接 3210、3211。若使用 Nginx，由管理员配置域名和证书，`nginx -t` 通过后重载。应用发布完成后可按下节核对公网入口。 [现有 Nginx 配置说明](Nginx前后台接入与静态资源压缩.md)

### 公网发布验收

发布命令会在暂存前检查 Shell，切换后核对回环前后台角色、构建版本、PWA 和静态入口，再复核现有客户 Socket。公网 HTTPS 准备好后，从 Windows 仓库根运行以下命令。发布 ID 可取部署输出 `.deploy-` 后的 32 位字符。

```powershell
node .\tool\deploy-via-ssh\verify-web-release.mjs <发布ID> <Profile> https://frontend.example.com/ https://admin.example.com/
```

公网验收额外核对两个 HTTPS 入口、前台 JS/CSS 的 gzip、identity 与 `Vary`。最后以已登录客户手动核对 WebSocket 实时回显、分片上传和桌面客户端下载。已有安装需要升级辅助程序时，按[旧机更新说明](#已部署服务器的受限辅助程序升级)核对现场和需要更新的文件。历史手工 Worker 会继续刷新业务实例，只有合规受管客户获独立运维授权。

## root 辅助程序及历史变更

三份辅助程序由[初装入口](../../tool/create-deploy-user/create-deploy-user.sh)安装至 `/opt/codex-web-provision/`，均为 `root:root 0700`。Deploy 的 SSH 发布通过既有限定入口发请求。独立运维 Shell 使用自己的 Unix Socket 和 systemd 实例。部署检查不会启动客户终端。

| 安装文件 | 当前来源 | 已归入初装的变更 |
| --- | --- | --- |
| `create-user` | [创建器内嵌的 CODEX_USER_HELPER](../../tool/create-deploy-user/create-deploy-user.sh) | 固定普通客户身份创建、受限标准输入、密码和目录校验、与服务／清理共用锁。 |
| `manage-services` | [manage-services.sh](../../tool/create-deploy-user/manage-services.sh) | 准备 Gateway 和 Worker、刷新客户 Socket、处理受限服务操作。 |
| `manage-customers` | [manage-customers.py](../../tool/create-deploy-user/manage-customers.py) | 客户存储扫描、定向停机、删除前撤销该客户的运维授权。 |
| `codexch-customer-shelld@.socket`、`codexch-customer-shelld@.service` | [Shell 安装器](../../tool/create-deploy-user/customer-shell/install.sh) | 按客户启用 Socket。守护程序按需以客户 UID 启动。客户端在 `/usr/local/bin/codexch-customer-shell`，授权在 `/etc/codexch-customer-shelld/`，监听在 `/run/codexch-customer-shelld/`。 |

在准备期放弃初始化时，用同版 root 私有目录下的 `sh delete-deploy-user.sh` 预览，确认后再传入 `--apply`。它清理受管 Shell 文件及空目录。发现业务配置、已启用实例、授权或未知文件时停止，交给应用卸载处理。详见 [账号准备说明](../../tool/create-deploy-user/README.md)。

从 root 初装源码目录只读比较安装内容时，可使用以下命令。对应文件完全一致时，`cmp` 返回 0。

```sh
sed -n "/<<'CODEX_USER_HELPER'/,/^CODEX_USER_HELPER$/p" create-deploy-user.sh |
  sed '1d;$d' | cmp - /opt/codex-web-provision/create-user
cmp manage-services.sh /opt/codex-web-provision/manage-services
cmp manage-customers.py /opt/codex-web-provision/manage-customers
```

## 核查与改动边界

| 核查内容 | 只读核查 | 确认有缺口时的改动范围 |
| --- | --- | --- |
| 当前发布输入与入口 | 核对构建输出、EXE、锁文件、服务工具、Node/npm 和归档范围 | 修正仓库内发布预检和缺项提示。 |
| root 一次性初始化 | 核对三份辅助程序的源码、历史补丁、目标元数据和 sudo 限定授权 | 本次确认历次必要变更已归入当前源码，保留现有 root 安装入口及授权。 |
| 服务准备及开通顺序 | 对照 systemd 模板、`prepare`、管理员绑定、客户 Worker 与 HTTPS 接入 | 修正新机清单和文档入口。 |
| 验证环境 | 本地静态检查、脚本语法、临时目录夹具 | 新机真实初始化、启动和跨 UID 验收单独记录。 |

## 手动工具入口

- [本机HTTP隧道](../../tool/localtest-via-ssh-tunnel/README.md)：只做端口转发，保持终端前台，Ctrl+C或关闭终端结束。
- [本机远程服务管理](../../tool/manage-service-via-ssh-tunnel/README.md)：一次SSH登录执行固定操作，命令完成断开，不保持隧道。
- [服务器本地服务管理](../../tool/manage-service/README.md)：在服务器Deploy终端执行，支持prepare/start/restart/stop/status/logs及中文启动/重启/停止。

日常由用户自己建立Web隧道；Agent仅在必要Web测试期间临时建立，测试结束立即关闭，不跨任务保留。共享tool/ssh-connection.ps1只解析参数，不建立连接或管理服务。详细命令集中在各目录说明，不在这里重复维护。

## 服务器监听与对外接入

部署在服务器上的 Web Gateway 以 `codex-web-gateway` 身份运行，前后台分别监听以下回环地址。每个入口的页面与 API 同源，Cookie 和路由相互隔离。

| 入口 | 服务器上的 HTTP 地址 |
| --- | --- |
| 客户前台 | `http://127.0.0.1:3210` |
| 管理后台 | `http://127.0.0.1:3211` |

通用部署只固定上述两个回环端口。公网监听端口、HTTPS 终止位置和是否需要中转端口，由运维按目标服务器的网络架构决定。反向代理可直接转发到上表中的对应地址。防火墙由服务器运维管理。

域名、证书、WebSocket、上传、压缩和代理缓存边界见 [CodexCH 的 Nginx 接入与静态资源压缩](Nginx前后台接入与静态资源压缩.md)。

前台分片上传的单次 PUT 请求最多携带 2 MiB 数据，反向代理及上游入口的请求体限制须允许该大小。验收时使用实际对外域名上传一个跨多片的文件，再用直达 Gateway 的 SSH 隧道对照。现场曾收到 Nginx 返回的 HTTP 413，日志显示 2 MiB 分片超过该站点默认的 1 MiB 限制。该站点调整 `client_max_body_size 150m;` 后上传恢复，此值为现场配置。小文件成功只能验证小请求，无法验证完整分片链路。

某台服务器的接入示例是由 Xray REALITY 接收公网 TCP `443` 流量，普通浏览器的 HTTPS 请求经该机的反向代理，按域名分别转发到回环 `3210` 和 `3211`。这是该服务器的入口配置。

## SSH隧道与TOTP扫码

SSH 测试隧道建立在运行浏览器的个人电脑上。默认在个人电脑的 `127.0.0.1:13577` 监听前台请求并转发到服务器的 `127.0.0.1:3210`，在个人电脑的 `127.0.0.1:24688` 监听后台请求并转发到服务器的 `127.0.0.1:3211`。个人电脑上的两个监听端口可以改用任意空闲端口，隧道建立成功后即可访问。私有 Windows 凭据不构成 Linux 接续前提。

1. 首次在SSH隧道后台地址打开页面，直接显示TOTP二维码，不输入初始化令牌、不设置管理员账号或密码。
2. 扫码后输入身份验证器的6位动态码确认；确认前仅有10分钟绑定/退出权限，不能管理客户。二维码在浏览器本地生成，手工密钥是折叠备用项；重新生成会替换待绑定密钥。
3. 确认后旧绑定会话失效，后续后台登录只输入TOTP。SHA1/6位/30秒、相邻一步容差、成功动态码防重放保持；刚用过的码不能立即再用于登录。
4. 已绑定的旧数据库保留原密钥及客户信息，旧管理员密码不能继续登录；不因发布重新配对。旧root-only初始化令牌文件可能仍在，现行程序不读取、不要求，也不自动删除；新版准备源码不再生成这些文件。
5. 绑定/退出/会话失效时清除页面中的密钥及二维码，不把真实二维码截图保存到验收。无自动密钥重置入口，遗失验证器须用户授权维护。

初始化/绑定要求真实环回连接、127.0.0.1或localhost Host且无Forwarded/X-Forwarded/Via/X-Real-IP转发头，反向代理不能绑定。为避免其他本机Linux客户在首次使用时抢绑，生产Linux额外核对内核TCP连接记录中的实际对端UID必须是codex-web-deploy；不接受自报用户名或HTTP头，无法核实则停止绑定，不新增令牌输入或sudo授权。直接隧道HTTP使用环回Cookie，反代HTTPS使用Secure Cookie；不得删除代理转发标记来绕过绑定限制。

## 继续验收

完成扫码绑定和客户开通后，使用两个受管客户验证 UID 隔离，并在真实 Codex 会话中核对历史、增量、刷新恢复与文件操作。隔离与功能当前进度见 [R01](../dev-progress/R01.md)。

## 已部署服务器的受限辅助程序升级

日常应用更新仍走 SSH 发布。确需更新受限辅助程序时，管理员按[账号准备说明](../../tool/create-deploy-user/README.md)用同版完整目录重跑 root 初始化入口。仅涉及 `manage-customers` 的改动在下一次使用受限入口时生效。涉及 Worker 定义或实例路径的变更，按需 `prepare` 或按实际 UID 刷新实例。历史现场补丁和 SHA-256 保存在[验收记录](../acceptance/20261211-R01-manual-Q-261210-root安装与残留复扫.md)。

早期独立运维 Shell 可以执行 `EXEC` 和打开 PTY，但其 `provision verify` 仍需要 root。若 SSH 发布预检在这里收到「需要 root 执行」，先从当前源码的完整 `tool/create-deploy-user` 目录更新该服务器的辅助程序。更新后，Deploy 应能运行只读 `verify`，授权管理仍由 root 执行。后台的客户 Worker 启动、停止和重启也依赖新版 `manage-services`。

已部署的 SG_TEST 在 Q-261224-1 使用[两文件专项更新](../acceptance/20261224-R01-auto-Q-261224-1-SG_TEST辅助程序专项更新.md#sg_test-root-执行步骤)。管理员先从检查输出确认现有文件来源，再备份并安装，只更新 `provision` 与 `manage-services`。旧机存在其他改动时，先按实际差异另行确定更新范围。

### SG_PROD 与 SG_TX 已部署旧机（Q-261225-1）

两台的旧 `provision verify` 以 Deploy 执行均返回 1「需要 root 执行」。本轮只读试跑新版候选，SG_PROD 校验 2 个受管 Socket，SG_TX 校验 4 个。两台均需要管理员更新 `provision` 与支持单 Worker 启停的 `manage-services`。后者是 `root:root 0700`，其原件哈希由 `check` 在 root 侧确认。

把 `tool/create-deploy-user/` 下的 `upgrade-installed-261225.py`、`upgrade-sg-test-261224.py`、`manage-services.sh`、`customer-shell/provision.py` 复制到同一个 root 管理的目录并保留层级。目录及文件须由 root 拥有，组和其他用户不可写。只需这四个源文件。

在各自机器的该目录由 root 执行。以 SG_PROD 为例，SG_TX 两处参数都换为 `SG_TX`。

```bash
/usr/bin/python3 -I -B ./upgrade-installed-261225.py SG_PROD check &&
  /usr/bin/python3 -I -B ./upgrade-installed-261225.py SG_PROD apply
```

专项更新核对不同服务器的 SSH 主机公钥指纹、系统 Python 和旧文件 SHA-256。成功时打印 root 私有备份目录和 Deploy 校验结果。需回退时，同机用 `rollback /root/实际备份目录` 替换 `apply`。操作只替换两个辅助文件，不调用服务启停。管理员回执后，以 Deploy 复核 `provision verify`，再择空闲窗口发布应用和验收后台 Worker 管理。
