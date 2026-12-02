# 开发进度标记文件

先读项目 [README.md](../../README.md)，按其引导完整阅读 [AGENTS.md](../../AGENTS.md)，再核对 [status.md](status.md) 与[多轮计划](../../prompt/routemap/系统名称待填写-多轮开发总计划-v1.0.md)。

- `status.md` 是总表：轮次状态、已完成轮数/N、验收通过数/M、阻塞、实际分支和下一步。N、M 从已确认计划填写，未确定时写“待配置”。
- 总表的“当前活动任务与交接检查点”是开发／文档／讨论／排查的唯一当前接续入口；接手先核对最后成功动作、正在执行状态、剩余步骤和下一条具体动作，详见 [工作流说明](../workflow.md)。
- [acceptance.md](acceptance.md) 按原验收 ID 记录实际状态及证据；`prompt/routemap/` 只提供定义，不回写当前进度。
- 只有获授权开始某轮时才建立真实 `Rxx.md`，记录任务勾选、真实验收与证据、变更清单、交接和可复制的 Git title/description。
- [R01（示例）.md](R01（示例）.md) 仅演示填写结构，不表示 R01 已开始，不参与轮次、验收或用时统计。
- 详细过程按日追加到 `../dev-log/dev-{YYYYMMDD}.md` 单文件；问答进入 `../../prompt/QA-log/QA-{YYYYMMDD}.clog`。
- 状态和验收分开；未测试写 `NOT_RUN`，文档维护不计入开发轮次完成量。模板行不是真实需求或验收项。
- 当前阶段以 `status.md` 为准；常规进度变化只更新本目录，AGENTS、README 与计划源文件不例行修改。
- 新项目初始化从零记录；已有真实进度必须保留，不因复用模板或换聊天清零。

## 开发进度 - 快照文件机制

请遵循[开发进度快照约定文件](status-snapshot/ReadMe.md)执行。

## 验收进度 - 快照文件机制

请遵循[验收进度快照约定文件](acceptance-snapshot/ReadMe.md)执行。
