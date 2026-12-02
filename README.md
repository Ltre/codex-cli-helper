# Codex CLI Web Monitor

待填写：用一段话说明系统服务于谁、解决什么问题、主要使用场景是什么。内容应与已确认的需求规范一致。


## 项目目标

待填写：列出项目的主要目标及可衡量的成功条件，并说明首版边界。


## 功能范围

以下为需求规范确定的建设范围，具体功能以实际实现和验收结果为准。

待填写：概述已确认的功能模块、明确不做的内容及条件功能。不要把计划中的能力写成已经实现。

## 技术方案

| 部分 | 选定方案 |
| --- | --- |
| 前端 | Vue 3、TypeScript、Vite、Pinia、Vue Router |
| 界面 | PrimeVue、Tailwind CSS、统一 Codex 风格主题 |
| 后端 | Node.js、TypeScript、Fastify |
| 数据与实时通信 | SQLite WAL、会话文件存储、WebSocket 与 HTTP 补传 |
| Codex 集成 | 官方 App Server 本地 stdio 协议 |
| 部署目标 | Linux、systemd、HTTPS 反向代理 |

详细功能边界与架构见[完整需求与技术规范](prompt/idea/master/系统完整需求与技术规范-v1.0.md)。该文件尚为模板时，不视为已经确认需求或技术选型。

## 开发与协作（这里别动）

了解项目后，参与开发或维护前请完整阅读 [AGENTS.md](AGENTS.md)。阅读顺序、进度入口、固定保存位置、日志、测试及 Git 约定统一在该文件说明，本 Readme 不重复展开。
