# 开发进度标记文件

先读项目 [Readme.md](../../Readme.md)，按其引导完整阅读 [AGENTS.md](../../AGENTS.md)，再核对 [status.md](status.md) 与 [50 轮计划](../../prompt/routemap/[系统名称待填写]-多轮开发总计划-v1.0.md)。

- `status.md` 是总表：轮次状态、完成轮数/50、验收通过数/42、阻塞、实际分支和下一步。
- [acceptance.md](acceptance.md) 按原验收 ID 记录实际状态及证据；`prompt/routemap/` 只提供定义，不回写当前进度。
- 只有获授权开始某轮时才建立 `Rxx.md`，记录任务勾选、真实验收与证据、变更清单、交接和可复制的 Git title/description。
- 详细过程按日追加到 `../dev-log/dev-{YYYYMMDD}.md` 单文件；问答继续进入 `../../prompt/QA-log/QA-{YYYYMMDD}.clog`。
- 状态和验收必须分开；未测试写 `NOT_RUN`，文档维护不计入开发轮次完成量。
- 当前阶段以 `status.md` 为准；常规进度变化只更新本目录，AGENTS、Readme 与计划源文件不例行修改。
