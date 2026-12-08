## 系统架构概览（简述版）261208

本系统将服务器上的 Codex CLI 接入浏览器。客户通过 Web 前台使用自己绑定的 Codex 运行环境，管理员通过 Web 后台管理客户账号和运行环境。

服务器上的运行职责由三个角色承担。**Gateway** 接收前后台的 Web 请求，**客户 Worker** 以对应 Linux 用户的身份运行 Codex，**管理进程** 负责创建 Linux 用户、配置 Worker 等需要系统权限的操作。

### 1. Gateway 本身就是前后台 Web 服务

`codex-web-gateway.service` 以 `codex-web-gateway` 身份运行一个 Node.js 进程。**这个进程创建两个 Fastify HTTP 实例，并直接监听两个回环端口。**

| Web 入口 | 服务器上的监听地址 | 提供的内容 |
| --- | --- | --- |
| 客户前台 | `http://127.0.0.1:3210` | 前台页面和客户 API |
| 管理后台 | `http://127.0.0.1:3211` | 后台页面和管理员 API |

两个入口都在同一个 Gateway 进程里。Gateway 负责登录认证、账号与运行环境的绑定，以及把相关请求交给 Worker 或管理进程。对外部署时，反向代理可以直接把这两个地址作为上游。[服务入口代码](../../apps/server/entry.ts:12)

### 2. 客户 Worker 负责运行 Codex

Web 客户登录后可选择已绑定的运行环境。每个运行环境对应一个普通 Linux 用户及其专属 Worker。Gateway 根据客户选择的环境，把请求转发给对应的 Worker。

Worker 以该 Linux 用户身份运行，按需使用服务器共享的 Codex CLI 启动 App Server。各环境使用各自 HOME 下的 `.codex` 目录保存配置、登录状态和会话数据。[Codex 启动代码](../../apps/server/codex.ts:64)

### 3. 管理进程处理 Linux 和服务操作

管理员访问的后台页面和 API 由 Gateway 在 `3211` 提供。涉及创建或删除 Linux 用户、准备 Worker 等系统操作时，Gateway 完成权限校验，再通过本机 Unix Socket 请求独立的管理进程。

管理进程以 `codex-web-deploy` 身份运行，必要时调用受限授权的 root 辅助程序。`codex-web-deploy` 也用于服务器部署。[管理进程实现](../../apps/server/manager.ts:14)
