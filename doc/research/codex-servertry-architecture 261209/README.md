# Codex 托儿所 · 系统架构图

本次以 `Ltre/codex-cli-helper` 仓库的 **`dev/2612-s2-SERVERTRY`** 分支为分析对象，而不是早期需求文档中的预设架构。

代码基线：[3983b95a0460305f7b518ce2432c08d74689f7bc](https://github.com/Ltre/codex-cli-helper/commit/3983b95a0460305f7b518ce2432c08d74689f7bc)。

当前系统已经形成三个相互独立的服务角色：

- **Gateway**：统一提供 Web 前台、管理后台、身份认证、运行环境绑定及请求路由。
- **Manager**：独立管理进程，负责 Linux 用户开通、Worker 配置及受限系统管理操作。
- **Worker**：以各个客户对应的 Linux UID 运行，负责 Codex App Server、会话、文件管理等实际业务。

其中有一个重要的架构特征：**Web 前台和 Web 管理后台虽然使用不同端口，但实际由同一个 Gateway Node.js 进程中的两个 Fastify 实例提供，并不是两个独立服务进程。**

## 一、完整系统架构总图

![Codex 托儿所服务治理与权限隔离架构图](images/codex-servertry-architecture.png)

[高清 PNG 架构图（2100 × 1500）](images/codex-servertry-architecture.png) · [SVG 矢量架构图（可无损放大）](images/codex-servertry-architecture.svg)

图中的蓝色线路代表业务通信，棕色线路代表服务治理及受限提权，灰色虚线代表文件和配置依赖。

## 二、系统涉及的身份及权限关系

这里必须区分 Web 层身份和 Linux 操作系统层身份，两者并不是同一个概念。

| 身份 | 类型 | 主要职责 | 系统权限 |
|---|---|---|---|
| Web 管理员 | 应用身份 | 管理客户、运行环境、业务审计 | 通过受限管理 API 操作 |
| Web 客户 | 应用身份 | 使用 Codex、管理文件、会话 | 仅访问已绑定环境 |
| `codex-web-gateway` | Linux 用户 | 提供前后台 Web 服务 | 非 root，无 sudo |
| `codex-web-deploy` | Linux 用户 | 部署发布、运行 Manager | 固定命令的受限 sudo |
| `codex-user-*` | Linux 用户 | 运行 Worker、Codex App Server | 普通 UID，无 sudo |
| `root` | Linux 超级用户 | 系统初始化、安装受限辅助程序 | 系统级权限 |

此外，还有一层独立的 OpenAI／ChatGPT 账号身份，用于 Codex 自身的认证及额度管理。

## 三、服务治理架构

![服务治理架构](images/service-governance.png)

[SVG 矢量图](images/service-governance.svg)

实际注册的 systemd 单元如下：

| systemd 单元 | 运行方式 |
|---|---|
| `codex-web-gateway.service` | 常驻服务 |
| `codex-web-manager.socket` | 管理接口监听 |
| `codex-web-manager.service` | Socket 激活 |
| `codex-web-worker@.socket` | 按 UID 实例化 |
| `codex-web-worker@.service` | 按 UID 实例化并激活 |

Manager 和 Worker 通过 systemd 传入的文件描述符 FD 3 接收 Socket 连接。

代码依据：[manage-services.sh](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/tool/create-deploy-user/manage-services.sh#L194-L281)、[http.ts](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/apps/server/http.ts)。

## 四、Web 客户与 Linux 用户的绑定关系

当前代码已经实现了一个 Web 客户绑定多个 Linux 运行环境的机制。

![用户与运行环境绑定关系](images/user-environment-binding.png)

[SVG 矢量图](images/user-environment-binding.svg)

数据库中的 `environment_bindings` 表对 UID 设置了 `UNIQUE` 约束，因此：

- 一个 Web 客户可以绑定多个 Linux UID。
- 一个 Linux UID 最多绑定一个 Web 客户。
- 每个 UID 对应独立的 Worker 服务实例。
- 各个运行环境具有独立 HOME、Codex 认证状态及会话数据。
- 前端使用环境 ID，Gateway 根据数据库绑定关系解析真实 UID，而不是直接信任用户提交的 UID。

代码依据：[accounts.ts](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/apps/server/accounts.ts)、[gateway.ts](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/apps/server/gateway.ts#L60-L86)。

## 五、Codex CLI 与 App Server 的运行关系

![Codex CLI 与 App Server 的运行关系](images/codex-app-server.png)

[SVG 矢量图](images/codex-app-server.svg) · [Mermaid 源文件](images/codex-app-server.mmd)

这里有一个需要特别注意的实现细节。

**目前代码是一 UID 对应一个 Worker 服务实例，但并非一个 UID 永远只运行一个 Codex App Server 进程。**

`Conversations` 在会话操作、消息处理、模型查询和额度查询等业务中可以按需创建 Codex 实例；`CodexAccount` 也维护用于账号操作的 Codex 实例。

Worker 启动 App Server 使用的主要参数为：

```bash
codex -c 'sandbox_mode="danger-full-access"' \
  app-server --listen stdio://
```

App Server 不直接监听对外网络端口，Worker 通过子进程标准输入、标准输出进行 JSON-RPC 通信。

涉及的主要接口包括：

| 接口 | 用途 |
|---|---|
| `initialize` | 初始化协议连接 |
| `account/read` | 查询 Codex 认证状态 |
| `account/login/start` | 发起 Codex 登录 |
| `thread/start` | 创建会话 |
| `thread/resume` | 恢复会话 |
| `turn/start` | 发起消息处理 |
| `turn/steer` | 插队发送消息 |
| `turn/interrupt` | 停止当前回合 |
| `account/rateLimits/read` | 查询额度 |

代码依据：[codex.ts](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/apps/server/codex.ts)、[conversations.ts](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/apps/server/conversations.ts)、[codex-account.ts](https://github.com/Ltre/codex-cli-helper/blob/3983b95a0460305f7b518ce2432c08d74689f7bc/apps/server/codex-account.ts)。

## 六、系统安全隔离架构

![系统安全隔离架构](images/security-layers.png)

[SVG 矢量图](images/security-layers.svg)

第一层：**Web 身份权限**。Cookie 会话、前后台身份隔离、管理员 TOTP、CSRF、账号有效期、环境绑定校验。

第二层：**Gateway 路由权限**。校验环境 ID、查询绑定 UID、校验 root 所有的 Worker 注册文件、限制可转发的业务接口。

第三层：**Unix Socket 权限**。SocketMode=0660、受控属主和属组、独立 UID 对应 Socket、systemd 激活。

第四层：**Linux 进程及文件系统隔离**。

- 普通客户 UID、客户私有 GID、HOME 权限 0700。
- `NoNewPrivileges=yes`、`CapabilityBoundingSet` 为空、`ProtectSystem=strict`。
- 遮蔽其他客户 HOME、禁止访问 Docker Socket。

第五层：**Codex 执行策略**。App Server 启动前检查外部隔离环境；支持请求审批、自动执行及只读策略；审批与所属环境及会话关联。

### 客户 Worker 的文件系统视图

![客户 Worker 的文件系统视图](images/worker-filesystem.png)

[SVG 矢量图](images/worker-filesystem.svg)

这是当前分支最重要的安全设计之一：将主要执行隔离边界建立在 Linux UID、systemd 和 mount namespace 上，而不是完全依赖 Codex 自身的沙箱实现。

`danger-full-access` 不代表获得 Linux root 权限，也不能因此突破外层只读挂载及 UID 权限边界。

## 七、服务器上的目录与数据归属

```text
Linux Server
│
├── /opt/codex-web-monitor/
│   ├── runtime/              # 共享 Node.js 运行时
│   ├── dist/
│   │   ├── server/           # 后端程序
│   │   ├── web/              # Web 前后台静态资源
│   │   └── desktop/          # 桌面客户端发布文件
│   └── node_modules/
│       └── @openai/codex/    # 共享官方 Codex CLI
│
├── /opt/codex-web-provision/
│   ├── create-user           # root 固定辅助程序
│   └── manage-services       # root 固定辅助程序
│
├── /etc/codex-web-monitor/
│   ├── gateway.json
│   └── workers/
│       ├── 1001.json
│       └── 1002.json
│
├── /var/lib/codex-web-monitor/
│   └── accounts.sqlite       # Gateway 业务数据库
│
├── /run/codex-web-monitor/
│   ├── manager.sock
│   ├── worker-1001.sock
│   └── worker-1002.sock
│
└── /home/
    ├── codex-web-deploy/
    │
    ├── codex-user-a/
    │   ├── .codex/
    │   │   └── sessions/
    │   ├── mydir/codex/
    │   │   ├── upload/
    │   │   ├── trash/
    │   │   ├── workspace/
    │   │   └── desktop/
    │   └── .local/state/
    │       └── codex-web-monitor/
    │
    └── codex-user-b/
        └── ...               # 同样的独立目录结构
```

## 八、此次代码分析发现的几个重要细节

| 项目 | 当前实际实现 |
|---|---|
| 前后台是否独立进程 | 否，共用一个 Gateway 进程 |
| 管理员认证 | 单人后台 TOTP 动态码，首次绑定经 SSH 隧道 |
| Gateway 是否拥有 sudo | 否 |
| Manager 是否拥有 sudo | 仅限固定授权命令 |
| 是否自动创建 Linux 客户 | 支持通过后台、Manager 及 root helper 分阶段创建 |
| Worker 是否一直运行 | 通过 systemd Socket 按需激活 |
| Codex CLI 是否每用户单独安装 | 否，共享程序，各自独立 HOME |
| App Server 是否一 UID 一个 | 代码未施加这样的进程数量限制 |
| 实时回复机制 | App Server 通知、Worker 状态管理、HTTP 长轮询 |
| Socket.IO 主要作用 | 会话列表变化通知及 Worker 不可用通知 |
| 历史会话来源 | Codex 原生 rollout 数据及 Worker SQLite 补充记录 |
| 桌面客户端传输 | 使用现有前台 Web 文件接口 |
| 旧桌面同步接口 | 服务端仍保留部分 `/api/desktop/*` 接口及 `DesktopFiles` 模块 |

### 核查范围说明

本次架构图依据指定分支的实际服务入口、服务安装脚本、认证代码、数据库结构、Worker、Codex 适配器、会话管理及桌面客户端传输代码绘制。

没有连接实际部署服务器验证 systemd 运行状态、进程数量、真实挂载情况或安全隔离效果，因此图中描述的是**当前代码实现的架构，而非生产服务器实测拓扑**。图中的 UID 1001、1002 等为示例值。

本次仅进行了只读分析及架构图制作，没有修改仓库、提交代码或写入项目日志。

> 打包说明：总架构图保留原始 PNG 和 SVG；聊天内的分项图转换为独立 PNG/SVG，以便普通 Markdown 阅读器直接显示。所有本地图片引用均使用相对路径。
