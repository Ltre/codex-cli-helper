# R01构建、部署与SSH预览

当前任务、运行资源和完成度只查[status检查点](dev-progress/status.md)。本说明保存使用方法，详细结果见[本次验收](acceptance/20261204-R01-auto-双入口TOTP部署与接续.md)。

## 构建与发布

Windows 发布端和 VPS 私有运行时都支持从 Node.js 22.16.0 到 26.15.0 的正式版本，其中 23 系列从 23.8.0 起支持，以提供项目使用的 SQLite 备份接口。源码和发布目录分开，Linux 现场开发按[接续说明与通用提示词](linux-development-handoff.md)。标准源码环境运行 `npm ci`、`npm run typecheck`、`npm test` 和 `npm run build`，构建输出 `dist/server` 及 `dist/web`。生产依赖按锁文件以 `npm ci --omit=dev` 安装，VPS 运行时位于 `/opt/codex-web-monitor/runtime`。

qrcode是前端构建依赖，浏览器本地生成二维码，不调用外部服务。当前保留Node SQLite实验性提示与前端大chunk警告，不把它们当性能验收通过。

完整本机一键发布见[构建与SSH部署脚本](../tool/deploy-via-ssh/README.md)：无参数完成构建、校验上传、生产依赖、发布、按实际需要准备服务定义，最后重启及HTTP检查；定义未变且准备条件齐全时不重写systemd。独立运维继续使用专门的服务管理脚本。

## 全新 VPS 首次部署清单

1. **系统前置｜服务器管理员。** 准备由 systemd 管理的 Linux、SSH/SFTP、sudo、Bash、Python 3、OpenSSL、GNU 基础命令、`flock` 和解包工具。Linux x86_64 自动准备私有 Node 22.23.5 时还需 `curl`、`tar`、`xz` 和访问 Node/npm 下载源。其他架构先提供符合版本范围的项目私有 Node.js 和 npm。确认回环端口 3210、3211 可用。公网 HTTPS 可在回环验收后接入。
2. **root 一次性初始化｜VPS root。** 从同一已审核版本取得整个 `tool/create-deploy-user/` 目录，放入 root 控制的目录，例如 `/root/codex-web-bootstrap/`。进入该目录执行 `sh create-deploy-user.sh`。它准备 `codex-web-deploy`、发布目录、受限 sudo 规则和下表中的三个辅助程序。创建新 Deploy 账号时脚本会在终端提示设置本机密码。SSH 登录仍遵循服务器原有策略，使用密钥时另行配置 Deploy 的授权公钥，再实际测试 SSH 连接。如需核对权限，从 Deploy 可读取的已审核副本运行 `sh check-deploy-user.sh`。
3. **发布｜选择 Windows SSH 或 VPS 源码入口。** Windows 运行 `deploy.ps1 -Profile <名称>`，默认从本地 `.local/deploy-setup/deploy-setup.json` 读取 SSH 连接及桌面线路，脚本会为该目标编译桌面 EXE。也可以用 `codex-web-deploy` 登录 VPS，在源码的 `tool/deploy` 目录直接运行 `sh deploy.sh`，无需发布配置即可构建和发布 Web 与服务端。两种方式共用版本切换及前后台健康检查。详见[Windows SSH 发布](../tool/deploy-via-ssh/README.md)及[VPS 源码发布](../tool/deploy/README.md)。
4. **服务准备（`prepare`）｜由 SSH 发布按需触发。** 首次发布就会调用已安装的受限入口，准备 `codex-web-gateway`、systemd 定义、Gateway 配置、状态目录及管理 Socket，然后启动并验证两路 Gateway。标准流程无需先单独运行 `create-gateway-user.sh`，也无需照搬旧 VPS 的任何 Worker UID。
5. **管理员首次绑定与客户开通｜管理后台。** 用[本机 SSH 预览隧道](../tool/localtest-via-ssh-tunnel/README.md)访问后台并绑定管理员 TOTP。再建立 Web 客户，从后台创建并绑定其普通 Linux 运行环境。创建账号、准备 Worker、检查 Worker 就绪、绑定环境按此顺序进行。客户前台完成当前环境的 Codex 登录。复核前后台、真实会话及桌面上传和下载。准备未完成时保留原 UID 后续续办。
6. **HTTPS 接入｜服务器管理员。** 将各自的反向代理转到对应 Gateway 回环入口。已有 Nginx、Xray 或其他代理的主机按其实际拓扑接入。需要项目的可选 Nginx 站点模板时，按[部署权限说明](research/deployment-permissions.md#5-初始化与日常发布)设置域名和证书。

## root 辅助程序及历史变更

三份辅助程序统一由[初装入口](../tool/create-deploy-user/create-deploy-user.sh)安装至 `/opt/codex-web-provision/`，均为 `root:root 0700`。新机取同版完整目录，只执行该初始化入口一次。Deploy 的 SSH 发布通过已有白名单发请求。

| 安装文件 | 当前来源 | 已归入初装的变更 |
| --- | --- | --- |
| `create-user` | [创建器内嵌的 CODEX_USER_HELPER](../tool/create-deploy-user/create-deploy-user.sh#L148) | 固定普通客户身份创建、受限标准输入、密码和目录校验、与服务／清理共用锁。 |
| `manage-services` | [manage-services.sh](../tool/create-deploy-user/manage-services.sh) | sudo 无授权判读、显式 HOME 隔离、每 UID Worker 和 Socket、桌面 `desktopDir` 与 `noexec`、受限停止／扫描／删除请求。 |
| `manage-customers` | [manage-customers.py](../tool/create-deploy-user/manage-customers.py) | NUL 分隔扫描、分段进度、实例 cgroup 归类、定向停止和解除绑定后的 Worker 停机、完整清单与有界预览。源码 SHA-256 与最后一次 root 安装回执的 `8f0262d2…` 完全一致。 |

旧 VPS 如果需要更新受限辅助程序，由管理员从同版本的 root 私有副本重跑初始化入口。跟随[账号准备说明](../tool/create-deploy-user/README.md)核对旧状态。SSH 发布预检能核对存在、类型、属主、权限和受限 sudo 政策。若需要核对实际安装字节，由 root 在受保护目录中比较当前源码和安装文件。日常发布与历史临时补丁中的 `.review/` 上传路径属于不同环节，新机不依赖这些历史目录或当时的 PID/UID。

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

- [本机HTTP隧道](../tool/localtest-via-ssh-tunnel/README.md)：只做端口转发，保持终端前台，Ctrl+C或关闭终端结束。
- [本机远程服务管理](../tool/manage-service-via-ssh-tunnel/README.md)：一次SSH登录执行固定操作，命令完成断开，不保持隧道。
- [服务器本地服务管理](../tool/manage-service/README.md)：在服务器Deploy终端执行，支持prepare/start/restart/stop/status/logs及中文启动/重启/停止。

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

单UID回归、合成JSONL、RFC向量及可加载页面不能替代真实双UID/CLI/G0验收。用户先完成扫码绑定、创建Web测试账号并选择健康Worker，再用原终端正常Codex会话核对历史/增量/刷新恢复和文件主链。目录重命名/恢复、完整预览缩略图及完整监听/工具事件等缺口仍在R01交接，不自动开启R02/R03。

## 已部署服务器的受限辅助程序升级

日常应用更新仍走 SSH 发布。确需更新受限辅助程序时，管理员按[账号准备说明](../tool/create-deploy-user/README.md)用同版完整目录重跑 root 初始化入口。仅涉及 `manage-customers` 的改动在下一次使用受限入口时生效。涉及 Worker 定义或实例路径的变更，按需 `prepare` 或按实际 UID 刷新实例。历史现场补丁和 SHA-256 保存在[验收记录](acceptance/20261211-R01-manual-Q-261210-root安装与残留复扫.md)。
