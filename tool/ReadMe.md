# 实用工具索引

本文件 [ReadMe.md](ReadMe.md) 汇总 `tool/` 中的全部目录、脚本及配套文档，帮助选择入口。具体参数、前置条件和操作步骤见各子目录说明；本索引不维护开发进度。

## 目录与使用场景

| 目录 | 用途 | 执行位置与身份 |
| --- | --- | --- |
| [create-deploy-user/](create-deploy-user/README.md) | 准备部署账号、发布目录及受限管理授权，提供检查和准备期删除工具。 | Linux 服务器；创建/删除由管理员 root 执行，日常账号检查由 Deploy 执行。 |
| [create-gateway-user/](create-gateway-user/README.md) | 单独创建或删除 Gateway 系统运行账号，保持 `nologin`。 | Linux 服务器；管理员 root。 |
| [localtest-via-ssh-tunnel/](localtest-via-ssh-tunnel/README.md) | 建立本机 HTTP 预览隧道，访问服务器的客户前台和管理后台。 | 浏览器所在的 Windows 电脑；通过 SSH 认证。 |
| [manage-service-via-ssh-tunnel/](manage-service-via-ssh-tunnel/README.md) | 从个人电脑临时 SSH 登录，执行固定服务管理命令后退出。 | Windows 电脑；远端使用 `codex-web-deploy`。 |
| [manage-service/](manage-service/README.md) | 已登录服务器时，直接管理本项目服务。 | Linux 服务器；`codex-web-deploy`。 |
| [deploy-via-ssh/](deploy-via-ssh/README.md) | 完整构建、打包、SSH/SCP发布及生产依赖安装，按实际需要准备服务定义，最后重启并检查HTTP。 | Windows电脑；远端`codex-web-deploy`，发布到约定的`/opt/codex-web-monitor/`。 |
| [deprecated/](deprecated/) | 保留旧的手工普通用户脚本，不作为当前Web开通、部署或清理入口。 | 历史Linux root脚本，执行前另行核对用途。 |

账号准备与业务部署分阶段进行：创建 Deploy 时准备发布目录和授权入口，不要求应用已经部署。实际发布、运行身份、目录权限与写入边界见[部署身份与权限说明](../doc/research/deployment-permissions.md)，构建发布步骤见[部署与预览说明](../doc/r01-build-and-deploy.md)。

## Deploy 账号准备工具

此目录用于准备可登录的 `codex-web-deploy`。发布目录 `/opt/codex-web-monitor/` 由 Deploy 写入，Gateway 只读/执行；服务运行时的可写数据目录另按部署配置准备。

| 文件 | 说明 |
| --- | --- |
| [create-deploy-user/README.md](create-deploy-user/README.md) | 本组工具的使用入口，说明创建、补权、检查、删除及失败恢复。 |
| [create-deploy-user/create-deploy-user.sh](create-deploy-user/create-deploy-user.sh) | root 创建或为匹配的现有 Deploy 账号补齐配置，准备发布目录、固定 sudo 授权及三个受限辅助程序（后两者仍通过既有manage-services授权进入）。需同目录的服务辅助源码；不部署或启动应用。 |
| [create-deploy-user/check-deploy-user.sh](create-deploy-user/check-deploy-user.sh) | Deploy 登录后只读核对账号、HOME、目录权限与 sudo 政策；不执行服务管理或创建客户，不把业务尚未部署视为账号准备失败。 |
| [create-deploy-user/manage-services.sh](create-deploy-user/manage-services.sh) | root 受限服务辅助程序的源码，由创建器安装到 `/opt/codex-web-provision/manage-services`。处理固定项目的服务准备/管理、Worker 登记及限定站点/TLS 操作；日常服务管理使用下面的包装脚本。 |
| [create-deploy-user/delete-deploy-user.sh](create-deploy-user/delete-deploy-user.sh) | 准备期删除入口：无参数只预览，root 加 `--apply` 才执行。归档 HOME 和发布目录，撤销本工具授权并删除 Deploy 身份；发现已有部署配置或业务单元时停止，不承担应用卸载。 |
| [create-deploy-user/cleanup-deploy-user.sh](create-deploy-user/cleanup-deploy-user.sh) | 兼容旧命令，转交同目录的 `delete-deploy-user.sh`；参数和行为相同，没有另一套清理逻辑。 |
| [create-deploy-user/delete-old-deploy-user.sh](create-deploy-user/delete-old-deploy-user.sh) | 针对 2026-12-03 已核对旧状态的临时清理脚本，固定旧 UID/GID 1002；执行会删除旧 HOME 和发布目录且不备份。保留作历史用途，不用于当前新账号或其他服务器的常规清理。 |
| [create-deploy-user/TEST-STEPS.md](create-deploy-user/TEST-STEPS.md) | 账号准备阶段的检查与执行步骤，区分 root 创建/删除和 Deploy 登录核对。 |
| [create-deploy-user/REVIEW-PROMPT.md](create-deploy-user/REVIEW-PROMPT.md) | 供服务器 Agent 只读复核源码的提示词，限定检查范围，避免把账号准备扩展为业务部署。 |

创建器还安装 `/opt/codex-web-provision/create-user`，其源码内嵌在创建脚本中，供后台通过限定入口创建普通客户 Linux 身份；它不是本目录下另一份独立源文件，也不是下文的旧 `create-putong-user.sh`。

## Gateway 账号工具

`codex-web-gateway` 是由 systemd 使用的非登录运行身份，不用于 SSH 登录和发布。已有正确账号无需重建；部署阶段的 `prepare` 也会按实际情况检查和准备 Gateway。

| 文件 | 说明 |
| --- | --- |
| [create-gateway-user/README.md](create-gateway-user/README.md) | 说明 Gateway 身份用途、手工创建方式及权限边界。 |
| [create-gateway-user/create-gateway-user.sh](create-gateway-user/create-gateway-user.sh) | root 只创建固定系统用户和同名主组，使用 `nologin`，不建 HOME、项目目录或服务；已有同名用户时跳过，跳过不代表权限已核验。 |
| [create-gateway-user/delete-gateway-user.sh](create-gateway-user/delete-gateway-user.sh) | root 删除固定 Gateway 账号及同名空组，保留 HOME 和其他数据，不强制删除在用账号。没有预览模式，执行即尝试删除；不负责卸载服务。 |
| [create-gateway-user/REVIEW-PROMPT.md](create-gateway-user/REVIEW-PROMPT.md) | 交给服务器 Agent 的只读校验提示词，检查账号参数及边界，不执行创建或自动修复。 |

## HTTP 预览与日常服务管理

| 文件 | 说明 |
| --- | --- |
| [localtest-via-ssh-tunnel/README.md](localtest-via-ssh-tunnel/README.md) | Windows 手动建隧道的运行方法、端口选择和认证前置条件。 |
| [localtest-via-ssh-tunnel/start-tunnel.ps1](localtest-via-ssh-tunnel/start-tunnel.ps1) | 只建立两个 HTTP 端口转发，保持终端前台；Ctrl+C 或关闭终端即可结束，不管理服务。默认本机 `13577 → 服务器 3210`、`24688 → 服务器 3211`，以 `127.0.0.1` 或 `localhost` 访问；本机端口可自定。 |
| [manage-service-via-ssh-tunnel/README.md](manage-service-via-ssh-tunnel/README.md) | 个人电脑远程管理服务的参数和示例。目录名称沿用既定命名，实际执行一次 SSH 命令，不建立 HTTP 隧道。 |
| [manage-service-via-ssh-tunnel/manage-server.ps1](manage-service-via-ssh-tunnel/manage-server.ps1) | Windows 发起一次 SSH 登录，通过固定 sudo 入口管理服务，完成后关闭连接。无参数默认 `status`；`logs` 读取有限条数，不持续跟随。 |
| [manage-service/README.md](manage-service/README.md) | 在 Linux 服务器现场管理服务的用法与部署前置条件。 |
| [manage-service/manage-server.sh](manage-service/manage-server.sh) | Deploy 在服务器直接调用固定管理入口，不建立 SSH 连接；无参数默认 `start`。 |

两套服务管理脚本均支持 `prepare/start/restart/stop/status/logs`，以及中文“启动/重启/停止”。`prepare` 按已安装的受限 helper 模板写入/重写项目服务定义，不发布构建、不清空数据库或 TOTP；需要先满足各子目录说明中的部署前置条件。三类工具均不配置防火墙。

## 构建与SSH发布

| 文件 | 说明 |
| --- | --- |
| [deploy-via-ssh/README.md](deploy-via-ssh/README.md) | 完整部署步骤、服务准备的判断依据、前置环境与失败范围。 |
| [deploy-via-ssh/deploy.ps1](deploy-via-ssh/deploy.ps1) | Windows完整部署入口，无参数构建并发布、按需准备服务定义后重启验证；不提供运维选择参数，不建立HTTP预览隧道。可在本目录或项目根调用。 |
| [build-desktop/build.ps1](build-desktop/build.ps1) | 编译 Windows 原生桌面文件传输程序，输出 `dist/desktop/<Profile>/CodexCH.exe`。可在本目录或项目根调用。接口线路的本地配置检查和内嵌要求见[桌面客户端构建规则](build-desktop/AGENTS.md)。 |
| [deploy-via-ssh/deploy-release.sh](deploy-via-ssh/deploy-release.sh) | 上传到本次私有暂存目录，由Deploy准备私有运行时/生产依赖、对照源码及现场定义按需prepare，切换产物后重启并检查HTTP；不接收任意目录或命令。 |

## 共享文件与历史脚本

| 文件 | 说明 |
| --- | --- |
| [ssh-connection.ps1](ssh-connection.ps1) | 两个 Windows SSH 入口共用的配置读取和参数校验函数，不独立建立连接。读取私有 `.local/remote-test/ssh-connection.json`，同时使用用户和可选项目的已核验 `known_hosts`，保持严格校验；认证方式及配置说明见隧道子目录 README。 |
| [deprecated/create-putong-user.sh](deprecated/create-putong-user.sh) | 旧的 root 手工普通用户创建脚本：创建 Bash/HOME、可能安装 bubblewrap、写入 Codex 配置并检查 CLI 路径。它通过命令行接收密码且会输出密码，配置和提示含历史假设；不作为当前 Web 客户开通入口。 |
| [deprecated/delete-putong-user.sh](deprecated/delete-putong-user.sh) | 旧的 root 手工普通用户删除脚本：交互确认后删除用户/HOME并尝试清理邮件、任务及其他残留，包含递归删除。不是当前 Web 客户删除流程，不用于 Deploy 或 Gateway 清理，也没有默认只预览的约定。 |

旧脚本在这里按实际行为列明，不代表已按当前项目权限模型完成审核或验收。


## 普通客户管理与交互说明

| 文件/目录 | 用途与执行身份 |
| --- | --- |
| [manage-customer-user/](manage-customer-user/README.md) | 服务器端先扫描普通客户残留，管理员核对后带确认值执行删除；不是Deploy删号或旧普通用户脚本。 |
| [manage-customer-user/manage-customer-user.sh](manage-customer-user/manage-customer-user.sh) | Deploy包装入口，UID白名单、默认仅预览；删除还要求交互输入DELETE。 |
| [create-deploy-user/manage-customers.py](create-deploy-user/manage-customers.py) | 当前受限root客户扫描/删除实现，由创建器安装root:root/0700，不授予Deploy直接任意执行或编辑权。 |

交互、版本及普通UID/外层隔离边界见[Codex交互说明](../doc/research/codex-interaction.md)。所有当前结果仍只在doc/dev-progress维护。
