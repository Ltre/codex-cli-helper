# codex-cli-helper 升级 DEBUG 清单（0.174.0 → 0.180.0）

## 范围与结论

核查窗口 2026-12-14 至 2026-12-28。服务端已知版本为 0.174.0，路径为 /opt/codex-web-monitor/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex。以官方最新正式版 0.180.0 为候选目标，升级前再确认实际 latest。Alpha 不作为生产目标。

覆盖升级跨度内的已发布变更、实验能力、社区问题和项目回归风险。部分 PR 在 12 月 14 日前发布，但 0.174.0 尚未包含，故保留。P0 为上线阻断检查，P1 为核心回归或条件性风险。等级为本项目建议，不代表官方严重级别，也不表示已经确认本地故障。

## 使用方式

交给 Codex 在当前本地仓库执行 DEBUG。先读取项目规则、核对分支、HEAD 和未提交改动，定位真实调用点。用户本地代码可能领先 GitHub。不要用远程旧版代替。当前整理环境没有项目源码或服务器访问权限，因此下列项目影响均需现场核实。

1. 对每项记录本地文件与行号、调用链、当前行为、目标版本行为、复现条件、测试证据和结论。
2. 结论使用 已存在且兼容、已确认缺陷、潜在风险、不适用、证据不足。先处理 P0，P1 按实际使用情况排序。
2. 在隔离 HOME、测试账号及测试环境运行版本对照。先记录 0.174.0 基线，再测 0.180.0。避免使用生产凭据或消耗性真实任务。
4. 修复仅限确认的问题，遵循仓库授权和分支规则。保留原有权限隔离、日志与原生回显、计费与槽位语义。未经授权不升级生产、不修改官方组件、不执行 Git 写操作。
5. P0 未通过时阻止生产升级。P1 失败须说明影响、是否阻断及回滚策略。测试通过后由用户决定正式发布。

## 快速定位

| 范围 | 检查重点 |
|---|---|
| U01–U08 | 启动配置、权限、回显、额度、审批 |
| U09–U19 | 重连、账号、历史、自动审查、沙箱、MCP、删除 |
| U20–U32 | 配置与登录、进程、压缩、报告中的边界故障 |
| U33–U42 | schema、部署兼容、条件性回归 |

## 逐项 DEBUG

### U01 · P0 · CLI 配置覆盖与旧参数

**依据与状态** 0.175 / [#65357](https://github.com/openai/codex/pull/65357)。[原始 PR / Issue](https://github.com/openai/codex/pull/65357)。

**上游行为与触发条件** 普通 CLI 的 -c/--config 被弃用并限制旧键。该 PR 对 app-server 子命令有例外。

**项目 DEBUG** 查启动器、恢复和部署脚本实际 argv，分别对普通 CLI 与 app-server 测合法键、未知键及嵌套键。

**验收标准** 启动成功且实际权限与指定一致，记录例外；不全局删除 -c。

### U02 · P0 · 会话权限和工作目录继承

**依据与状态** 0.178 / [#67507](https://github.com/openai/codex/pull/67507) [#67508](https://github.com/openai/codex/pull/67508) [#67519](https://github.com/openai/codex/pull/67519)。[原始 PR / Issue](https://github.com/openai/codex/pull/67508)。

**上游行为与触发条件** 切换、恢复或 fork 时权限和工作目录可能与启动默认值不同；部分修复属于 TUI/CLI。

**项目 DEBUG** 用两个不同 cwd、权限的会话测试 start/resume/fork、断线与排队。核对服务端有效设置和 UID 绑定。

**验收标准** 不跨 UID 复用权限；未确认的权限变化不触发执行；队列只提交一次。

### U03 · P1 · 历史图片按需读取

**依据与状态** 0.178 / [#66785](https://github.com/openai/codex/pull/66785) [#67260](https://github.com/openai/codex/pull/67260)。[原始 PR / Issue](https://github.com/openai/codex/pull/66785)。

**上游行为与触发条件** 启用实验能力且请求 deferImages 时，历史图片可能变 imageRef；默认内联行为仍可用。

**项目 DEBUG** 定位历史分页及图片渲染，分别测试内联、引用、上传图、生成图、NFS 和读取失败；工具输出单独测试。

**验收标准** 引用按 thread/turn/item/index 获取；失败保留文本，旧版本可正常回退。

### U04 · P1 · 子代理元数据与 exec JSON 事件

**依据与状态** 0.176–0.178 / [#65606](https://github.com/openai/codex/pull/65606) [#66223](https://github.com/openai/codex/pull/66223) [#66678](https://github.com/openai/codex/pull/66678) [#66906](https://github.com/openai/codex/pull/66906)。[原始 PR / Issue](https://github.com/openai/codex/pull/66906)。

**上游行为与触发条件** 子代理创建、阶段和工具事件扩展，turn metadata 可能带状态及延迟预览；warning 可能使用 error 类型。

**项目 DEBUG** 查父子 thread 映射、未读与事件解析。模拟多个子代理、汇报、中断、未知事件和缺失字段。分清 exec JSON、RPC、rollout。

**验收标准** 不把 warning 当致命失败；不因新事件崩溃；子代理结果与主回复不重复计费。

### U05 · P1 · 额度供应商与金额语义

**依据与状态** 0.175 / [#65193](https://github.com/openai/codex/pull/65193) [#65091](https://github.com/openai/codex/pull/65091)。[原始 PR / Issue](https://github.com/openai/codex/pull/65193)。

**上游行为与触发条件** 额度查询可按 threadId 选供应商，部分供应商可能不可用，gateway 金额与百分比单位不同。

**项目 DEBUG** 检查 account/rateLimits/read、更新通知、账号切换和缓存。用缺失窗口、unlimited、金额、错误响应做测试。

**验收标准** 5 小时/周窗口和 reset 仅用真实返回；未知值显示不可用，禁止跨账号串用。

### U06 · P0 · 脱离沙箱重试需要独立审批

**依据与状态** 0.179 / [#67933](https://github.com/openai/codex/pull/67933)。[原始 PR / Issue](https://github.com/openai/codex/pull/67933)。

**上游行为与触发条件** 普通沙箱执行失败后，脱离沙箱重试需独立批准。项目如果按命令文本缓存审批会误授权。

**项目 DEBUG** 构造同命令两次审批，第二次分别接受、拒绝、取消；检查请求 ID 和对应执行项。

**验收标准** 每个审批请求独立决策，拒绝后任务结束且槽位释放。

### U07 · P0 · 符号链接只读约束

**依据与状态** 0.179 / [#68036](https://github.com/openai/codex/pull/68036)。[原始 PR / Issue](https://github.com/openai/codex/pull/68036)。

**上游行为与触发条件** 通过别名访问目录的只读限制得到修复，旧实现可能依赖此前不正确的可写行为。

**项目 DEBUG** 检查共享缓存、规则、技能和工作区符号链接。隔离环境下对真实路径和别名分别读写。

**验收标准** 只读目标始终拒写；允许的工作区仍可写；错误清楚反馈。

### U08 · P1 · Cloud 重连后的回复重复或缺失

**依据与状态** 0.179 / [#67796](https://github.com/openai/codex/pull/67796) [#68277](https://github.com/openai/codex/pull/68277)。[原始 PR / Issue](https://github.com/openai/codex/pull/67796)。

**上游行为与触发条件** 修复适用 Cloud thread。项目本地 App Server 不一定走相同路径。

**项目 DEBUG** 核对是否使用 Cloud；本地流断开后重新连接，对比历史与增量以及最终消息。

**验收标准** 不重复、不丢失、不二次计费；不使用 Cloud 时标记直接影响不适用。

### U09 · P0 · 运行中会话重连与重放

**依据与状态** 0.178–0.180 / App Server 文档。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** resume 可补发未完成 item 的 started、助手文本和最近 20,000 字符命令输出。重放尽力而为，可能先收到完成事件。

**项目 DEBUG** 中断 Web 连接但保持任务运行，随后恢复；重复重连、乱序、缺 started、历史与增量重叠都要覆盖。

**验收标准** 以 thread/turn/item 标识合并；文本不重复；终态及扣费幂等；缺失时可补读。

### U10 · P0 · 多账号切换与凭据格式

**依据与状态** 0.180 标签文档 / 实验能力。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** accountSession/switch 成功后可能卸载线程并发 account/updated、thread/closed。旧客户端刷新可能丢 other_sessions，logout 可注销全部。

**项目 DEBUG** 先确认项目是否使用该实验功能。测试同 UID 两账号与不同 UID；检查凭据由哪一版本写入，切换与恢复是否串缓存。

**验收标准** 不直接改 auth 文件；不跨账号复用历史或额度；旧客户端兼容性有明确处理。

### U11 · P0 · 人工审批能力协商

**依据与状态** 0.180 标签文档 / 实验能力。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** requiredHumanApproval 配合 experimentalApi；humanCommand 请求仅允许 accept/decline/cancel。没有支持客户端时可能拒绝。

**项目 DEBUG** 检查 initialize 能力、服务端请求分派、approvalId 与界面确认。测试自动审查启用时的人工检查点及重连。

**验收标准** 只有支持人工交互才声明能力；每次请求独立确认，无法处理时安全拒绝。

### U12 · P1 · 历史摘要分页和 null 降级

**依据与状态** 0.180 标签文档 / 实验能力。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** turns/list 的 summary metadata 包含 data、nextCursor；null 表示需原始 items，空数组和空游标表示无摘要事实。

**项目 DEBUG** 测试老会话、处理中重启、NFS、空摘要、分页和旧版本。核查项目是否启用 summary。

**验收标准** 不把 null 当无历史，分页直到游标结束；降级读取原始 items。

### U13 · P0 · 账号切换后历史不可见或权限配置丢失

**依据与状态** 报告 [#66569](https://github.com/openai/codex/issues/66569) / [#35657](https://github.com/openai/codex/issues/35657)。[原始 PR / Issue](https://github.com/openai/codex/issues/66569)。

**上游行为与触发条件** 历史账号归属和保存权限 profile 可能不匹配。#66569 含 Linux 0.178 复现，#35657 属账号可见性报告。

**项目 DEBUG** 用隔离账号目录测试切换后列表、直接读取和 resume；核对 CODEX_HOME、profile 及当前配置。

**验收标准** 不自动扩大权限或删除历史；区分不可见、无权限、不可恢复并显示原因。

### U14 · P0 · 自动审批默认值改变

**依据与状态** 0.176 / [#66480](https://github.com/openai/codex/pull/66480)；0.180 / [#68884](https://github.com/openai/codex/pull/68884)。[原始 PR / Issue](https://github.com/openai/codex/pull/68884)。

**上游行为与触发条件** 0.176 默认人工审查，0.180 对满足条件且未明确配置的 workspace-write 会话可默认 AutoReview。受 provider、策略、管理要求约束。

**项目 DEBUG** 查启动参数、配置层和审批 UI，比较未配置、显式 user、显式 auto-review、受管策略的实际结果。

**验收标准** 记录有效 reviewer；人工检查点仍需人工；自动审查等待期间不误释放槽位。

### U15 · P0 · Linux 沙箱拒绝规则与并发挂载

**依据与状态** 0.180 / [#68907](https://github.com/openai/codex/pull/68907) [#68890](https://github.com/openai/codex/pull/68890)。[原始 PR / Issue](https://github.com/openai/codex/pull/68907)。

**上游行为与触发条件** 修复 bind mount、符号链接别名绕过拒绝规则，以及并发沙箱误清理挂载点。

**项目 DEBUG** 在隔离测试机模拟两个并行任务共享临时路径、只读目录和链接；检查拒绝规则与任务退出顺序。

**验收标准** 拒绝路径不能经别名访问；一个任务退出不破坏另一个；不得关闭沙箱绕过。

### U16 · P1 · CLI 推理与服务等级参数

**依据与状态** 0.180 / [#68370](https://github.com/openai/codex/pull/68370) [#68374](https://github.com/openai/codex/pull/68374) [#68378](https://github.com/openai/codex/pull/68378) [#68914](https://github.com/openai/codex/pull/68914) [#68935](https://github.com/openai/codex/pull/68935)。[原始 PR / Issue](https://github.com/openai/codex/pull/68370)。

**上游行为与触发条件** 本地 exec/review 支持部分新参数，exec 的服务等级和审批审查参数适用范围各异。

**项目 DEBUG** 核对命令生成器按子命令和版本选择参数。检查用量统计取实际返回而非仅取配置。

**验收标准** 0.174 不传不支持参数；升级后模型、effort、服务等级与实际记录一致。

### U17 · P1 · MCP 长任务进度

**依据与状态** 0.180 / [#68372](https://github.com/openai/codex/pull/68372) [#68972](https://github.com/openai/codex/pull/68972)。[原始 PR / Issue](https://github.com/openai/codex/pull/68972)。

**上游行为与触发条件** 支持协商 MCP task，轮询任务并报告进度；通知可为 item/mcpToolCall/progress。

**项目 DEBUG** 模拟运行、等待输入、完成、取消、断线及进度丢失；按 thread/turn/item 匹配。

**验收标准** 进度不作为完成信号；完成或 turn 中断清理进度，不重发原工具调用。

### U18 · P0 · 配置重载导致后续请求持续失败

**依据与状态** 0.180 / 问题报告 [#70892](https://github.com/openai/codex/issues/70892)。[原始 PR / Issue](https://github.com/openai/codex/issues/70892)。

**上游行为与触发条件** 显式 sandbox 覆盖与 permissions 配置组合在 config.toml 重载后可能触发 invalid input parameter。报告平台 macOS，Linux 待验证。

**项目 DEBUG** 隔离启动线程，运行期间更改测试配置，再发消息、恢复并检查错误与槽位；保存脱敏日志。

**验收标准** 权限保持预期，失败有界并可诊断，不无限重试；先核实目标版本修复状态。

### U19 · P1 · 内部工作线程归档与删除限制

**依据与状态** 0.180 标签文档。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** 活跃内部 worker 的 archive/delete 可返回 -32600，由所有者控制其生命周期。

**项目 DEBUG** 检查删除主线程、子代理和 HOME 清理流程，模拟活跃与已释放 worker。

**验收标准** 失败不标成功，不直接删 rollout 绕过；普通线程仍按正常流程删除。

### U20 · P0 · 审批配置与有效权限来源

**依据与状态** 0.176–0.180 / [#66480](https://github.com/openai/codex/pull/66480) [#68884](https://github.com/openai/codex/pull/68884) [#66576](https://github.com/openai/codex/pull/66576)。[原始 PR / Issue](https://github.com/openai/codex/pull/66576)。

**上游行为与触发条件** 默认审批行为曾变化，恢复 worker 时还涉及工作区元数据保护。

**项目 DEBUG** 追踪配置覆盖优先级、受管要求、cwd、sandbox 和审批策略，检查恢复与派生。

**验收标准** 实际权限可追溯且不扩大；显式配置与受管要求按目标版本生效。

### U21 · P0 · 登录替换前策略校验

**依据与状态** 0.175 / [#65066](https://github.com/openai/codex/pull/65066)。[原始 PR / Issue](https://github.com/openai/codex/pull/65066)。

**上游行为与触发条件** 显式登录及 config server 策略验证关系到凭据替换；验证失败不应误判为登录成功。

**项目 DEBUG** 在测试 HOME 使用过期登录、拒绝策略、网络故障和重新登录，检查 account/read 与登录事件。

**验收标准** 失败保留可恢复状态；不得打印 token；设备码流程与浏览器登录分别测试。

### U22 · P1 · 恢复或派生时模型设置保留

**依据与状态** 0.178 / [#66960](https://github.com/openai/codex/pull/66960)。[原始 PR / Issue](https://github.com/openai/codex/pull/66960)。

**上游行为与触发条件** exec resume/fork 修复默认模型、provider、effort 覆盖已保存设置的问题。

**项目 DEBUG** 若项目使用 exec，测试无显式覆盖和有覆盖的 resume/fork。App Server 调用单独验证。

**验收标准** 无覆盖继承保存值，有覆盖使用明确选择，统计记录有效设置。

### U23 · P1 · 续接输入与管道语义

**依据与状态** 0.178 / [#67523](https://github.com/openai/codex/pull/67523)。[原始 PR / Issue](https://github.com/openai/codex/pull/67523)。

**上游行为与触发条件** exec resume/fork 修复显式提示与 stdin 并用时忽略管道输入。

**项目 DEBUG** 若使用该命令，比较仅提示、仅 stdin、两者并用并关闭管道；检验输入顺序。

**验收标准** 两份内容均按目标版本规则传入，无挂起或重复。

### U24 · P1 · 压缩期间排队消息丢失

**依据与状态** 0.177 / [#66531](https://github.com/openai/codex/pull/66531)；0.180 / [#68618](https://github.com/openai/codex/pull/68618)。[原始 PR / Issue](https://github.com/openai/codex/pull/66531)。

**上游行为与触发条件** 自动压缩期间发送的 steer 可能未进入下一次请求，后续压缩还涉及输入长度估算。

**项目 DEBUG** 在测试会话触发压缩并发送追加输入；记录接受、排队、实际送达和完成事件。

**验收标准** 追加内容进入正确 turn，失败可见，不重复执行。

### U25 · P1 · 项目指令加载超时

**依据与状态** 0.177 / [#66604](https://github.com/openai/codex/pull/66604)。[原始 PR / Issue](https://github.com/openai/codex/pull/66604)。

**上游行为与触发条件** 慢环境读取项目指令原先可能耗尽 10 秒，修复将共享期限放宽到五分钟。

**项目 DEBUG** 检查工作区及规则注入启动超时；模拟慢文件系统，区分启动与真正执行超时。

**验收标准** 慢加载有进度和明确超时；不跳过规则或提前释放任务槽。

### U26 · P1 · 历史 MCP 参数与错误截断

**依据与状态** 0.177 / [#66519](https://github.com/openai/codex/pull/66519)。[原始 PR / Issue](https://github.com/openai/codex/pull/66519)。

**上游行为与触发条件** 分页历史中的超大 MCP 参数可能保存为 null，错误及结果也可能受限。

**项目 DEBUG** 对大工具参数、错误、null 和分页恢复测试；核对是否需要按需读取原 item。

**验收标准** 截断可识别，缺失数据不被视作空调用；历史不导致内存暴涨。

### U27 · P1 · MCP 启动失败后重试

**依据与状态** 0.176 / [#65734](https://github.com/openai/codex/pull/65734) [#65753](https://github.com/openai/codex/pull/65753)；0.179 / [#67948](https://github.com/openai/codex/pull/67948)。[原始 PR / Issue](https://github.com/openai/codex/pull/67948)。

**上游行为与触发条件** 旧 MCP 对发现请求拒绝的兼容处理及临时 HTTP 错误重试变化，可能导致工具迟到。

**项目 DEBUG** 模拟 HTTP 408/429/500/502/503/504、旧 stdio 服务和恢复后的下一 turn。

**验收标准** 工具恢复可见，不重复执行写操作；永久错误有提示及退避。

### U28 · P1 · Unix MCP 子进程清理

**依据与状态** 0.178 / [#66779](https://github.com/openai/codex/pull/66779)。[原始 PR / Issue](https://github.com/openai/codex/pull/66779)。

**上游行为与触发条件** 启动失败或退出时清理本地 stdio MCP 后代进程的行为修复。

**项目 DEBUG** 在 Linux 测试 MCP 启停、子进程树及失败启动，记录 PID、所属 UID 和内存。

**验收标准** 仅清理所属进程，不误杀其他用户；退出后无异常残留。

### U29 · P1 · 子代理持有 MCP 进程

**依据与状态** 12-26 报告 [#70920](https://github.com/openai/codex/issues/70920)。[原始 PR / Issue](https://github.com/openai/codex/issues/70920)。

**上游行为与触发条件** 父线程卸载后子代理可能仍持有 stdio MCP，长驻进程累计。报告需按目标版本复现。

**项目 DEBUG** 反复创建子代理、结束父线程、断开订阅，观察进程和内存，区分正常仍运行的子代理。

**验收标准** 所有者释放后资源可回收；未复现记录版本、条件及观察时长。

### U30 · P1 · 恢复重放已丢弃的 commentary

**依据与状态** 12-23 报告 [#70322](https://github.com/openai/codex/issues/70322)。[原始 PR / Issue](https://github.com/openai/codex/issues/70322)。

**上游行为与触发条件** steer 后恢复可能反复重放已弃用的 commentary，造成假活动。

**项目 DEBUG** 在流式输出时 steer，随后重复 resume，检查旧 item ID 和实际活跃状态。

**验收标准** 不将旧片段当新回复或计费；保留终态和去重记录。

### U31 · P1 · 历史列表来源字段为空

**依据与状态** 12-24 报告 [#70478](https://github.com/openai/codex/issues/70478)。[原始 PR / Issue](https://github.com/openai/codex/issues/70478)。

**上游行为与触发条件** thread/list 的 threadSource 可能为 null，thread/read 有值。

**项目 DEBUG** 比较列表与单条读取，测试子代理筛选及来源缺失。

**验收标准** 来源未知时保留可见记录或按需补读，不错误认定为普通线程。

### U32 · P1 · 工作区逻辑路径与物理路径不一致

**依据与状态** 12-22 报告 [#70161](https://github.com/openai/codex/issues/70161)。[原始 PR / Issue](https://github.com/openai/codex/issues/70161)。

**上游行为与触发条件** macOS 报告 resume 的 cwd 与 thread.cwd、runtimeWorkspaceRoots 可能不一致；Linux 待验证。

**项目 DEBUG** 用符号链接工作区测试 start/read/resume，检查真实路径与权限边界。

**验收标准** 界面路径、执行路径和允许写入范围一致；链接目标变更时重新确认。

### U33 · P1 · 线程缓存版本与分页

**依据与状态** 0.178 / [#66798](https://github.com/openai/codex/pull/66798)；0.180 标签 schema。[原始 PR / Issue](https://github.com/openai/codex/pull/66798)。

**上游行为与触发条件** 线程 itemsRevision 等字段可供缓存判断；历史页游标及元数据可能变化。

**项目 DEBUG** 比较 0.174 与 0.180 的 ThreadResumeResponse、分页返回，测试新增字段、游标重启、历史更新。

**验收标准** 旧缓存不覆盖新数据；游标异常不当作历史结束；缺字段有降级。

### U34 · P1 · exec goal 完成时机

**依据与状态** 0.178 / [#66928](https://github.com/openai/codex/pull/66928)。[原始 PR / Issue](https://github.com/openai/codex/pull/66928)。

**上游行为与触发条件** exec 在支持的活动 goal 下可能等待后续 turn，避免过早返回中间结果。

**项目 DEBUG** 仅在项目使用 exec goal 时验证进程退出、取消与超时；App Server 单独判断。

**验收标准** 槽位关联真实终态；不因首轮完成提前计费或释放。

### U35 · P1 · 动态能力与受管功能策略

**依据与状态** 0.180 / [#68404](https://github.com/openai/codex/pull/68404) [#68422](https://github.com/openai/codex/pull/68422) [#68431](https://github.com/openai/codex/pull/68431) [#68436](https://github.com/openai/codex/pull/68436)。[原始 PR / Issue](https://github.com/openai/codex/pull/68436)。

**上游行为与触发条件** 功能启用受 host policy 和管理配置限制，实验能力不可假定始终可用。

**项目 DEBUG** 核查实验 API、功能列表与实际请求，模拟策略禁用、旧版本及显式配置。

**验收标准** 禁用时界面正确降级；不绕过策略，不宣称支持未协商功能。

### U36 · P1 · RPC 新字段与事件兼容

**依据与状态** 174→180 标签 schema 对比。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** 抽查发现 ThreadResumeResponse 新增 itemsRevision、Turn 新增 clientTurnId、TurnToolOutput 新增 kind，配置读取增加 excludeOrigins。

**项目 DEBUG** 核对实际客户端类型、反序列化及未知字段处理；对照目标标签 schema 验证字段可空性。

**验收标准** 老版本缺字段与新版本额外字段均可处理；不把 clientTurnId 当服务端唯一身份。

### U37 · P1 · 工作区保护与技能目录

**依据与状态** 0.178 / [#66733](https://github.com/openai/codex/pull/66733) [#67048](https://github.com/openai/codex/pull/67048) [#67096](https://github.com/openai/codex/pull/67096)。[原始 PR / Issue](https://github.com/openai/codex/pull/66733)。

**上游行为与触发条件** 可写根重叠时保护工作区元数据的只读限制。

**项目 DEBUG** 测试 workspace-write 下 .git、规则与共享目录的合法写入和受保护路径，检查 fork/resume。

**验收标准** 元数据保护有效，项目正常文件可写；技能安装失败有明确原因。

### U38 · P1 · Linux 可执行文件兼容与部署

**依据与状态** 0.178 / [#66998](https://github.com/openai/codex/pull/66998)。[原始 PR / Issue](https://github.com/openai/codex/pull/66998)。

**上游行为与触发条件** Linux x86-64 musl 构建对不支持 AVX/BMI2 的旧 CPU 有兼容修复，替换时需核对实际平台包。

**项目 DEBUG** 检查架构、CPU、依赖路径、版本及启动；在测试部署验证服务用户可执行和回滚。

**验收标准** 服务使用预期二进制，版本一致；不覆盖运行中生产包进行实验。

### U39 · P1 · 归档中断及恢复

**依据与状态** 0.179 / [#68009](https://github.com/openai/codex/pull/68009)。[原始 PR / Issue](https://github.com/openai/codex/pull/68009)。

**上游行为与触发条件** 上游修复扫描 rollout 时修复中断归档的行为。

**项目 DEBUG** 用复制的测试 HOME 模拟归档中断，核对 list/read/resume 和项目删除记录。

**验收标准** 不误判历史已删除，不重复清理；保留可恢复备份。

### U40 · P1 · 历史输入与切换中的流式输出

**依据与状态** 0.176 / [#65646](https://github.com/openai/codex/pull/65646) [#66239](https://github.com/openai/codex/pull/66239) [#66510](https://github.com/openai/codex/pull/66510)。[原始 PR / Issue](https://github.com/openai/codex/pull/65646)。

**上游行为与触发条件** 相关修复针对上游客户端切换时流式片段丢失和输入串会话。项目需自行验证 Web 层。

**项目 DEBUG** 两个会话并行输出，快速切换并提交草稿，关闭后重新打开。

**验收标准** 输出归属正确，未发送草稿保持在原会话，历史可补齐。

### U41 · P1 · 登录态与额度事件隔离

**依据与状态** 0.174→0.180 回归检查。[目标标签 App Server 文档](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md)。

**上游行为与触发条件** 账号变更、额度通知和 UID 实例可能存在异步到达的旧事件。此项是项目风险推断。

**项目 DEBUG** 模拟登录退出、刷新、切换过程中旧通知延迟到达，检查实例与账号绑定。

**验收标准** 旧账号事件不更新新账号页面；未知或失效状态可恢复。

### U42 · P1 · 子代理源与生命周期区分

**依据与状态** 0.180 / [#66678](https://github.com/openai/codex/pull/66678) [#66789](https://github.com/openai/codex/pull/66789)；项目回归。[原始 PR / Issue](https://github.com/openai/codex/pull/66678)。

**上游行为与触发条件** 子代理、内部 worker 和普通会话可能有不同生命周期。项目需确认实际可用关联字段。

**项目 DEBUG** 测试多子代理、汇报、取消、复用、关闭主会话与历史恢复，记录父子 ID 和状态来源。

**验收标准** 不凭标题猜关联，不重复创建原生线程，未读数与任务槽位正确。

## 版本和证据边界

- [0.174 → 0.180 官方比较](https://github.com/openai/codex/compare/rust-v0.174.0...rust-v0.180.0)
- 正式版发布页 [0.175](https://github.com/openai/codex/releases/tag/rust-v0.175.0) · [0.176](https://github.com/openai/codex/releases/tag/rust-v0.176.0) · [0.177](https://github.com/openai/codex/releases/tag/rust-v0.177.0) · [0.178](https://github.com/openai/codex/releases/tag/rust-v0.178.0) · [0.179](https://github.com/openai/codex/releases/tag/rust-v0.179.0) · [0.180](https://github.com/openai/codex/releases/tag/rust-v0.180.0)。
- [目标版本协议 schema](https://github.com/openai/codex/tree/rust-v0.180.0/codex-rs/app-server-protocol/schema/json) 与 [基线 schema](https://github.com/openai/codex/tree/rust-v0.174.0/codex-rs/app-server-protocol/schema/json) 可用于复核。生成 schema 不等于运行时能力全部启用。
- [#66569](https://github.com/openai/codex/issues/66569)、[#70892](https://github.com/openai/codex/issues/70892)、[#70920](https://github.com/openai/codex/issues/70920)、[#70322](https://github.com/openai/codex/issues/70322)、[#70478](https://github.com/openai/codex/issues/70478)、[#70161](https://github.com/openai/codex/issues/70161) 为问题报告，修复状态需再次核查。
- 本清单基于既有预警、正式版发布说明、部分 PR、目标标签文档与抽查 schema。没有逐一审计全部提交，也没有验证本地代码。实验接口按实际版本及协商结果判断，main 文档不能直接作为正式版支持的证明。U41 等为项目侧推断。

## 回归顺序

1. 测试环境启动、设备码登录、账号切换、额度读取。
2. 两个 UID、每 UID 单实例、多会话并行、排队与槽位释放。
3. 原生与日志回显，断线恢复、历史图片、子代理、审批和异常终态。
4. 只读与工作区写权限、符号链接、并发沙箱、配置热重载。
5. 归档删除、HOME 清理、MCP 子进程回收，使用测试数据。
6. 保留 0.174.0 的独立回滚版本和测试前备份。切换时避免两个版本同时写同一凭据目录。对数据格式变更先验证回退。

## Codex 输出表

| 编号 | 本地位置 | 实际影响 | 测试证据 | 修复建议 | 结论 |
|---|---|---|---|---|---|
| 待填 | | | | | |

每项保留日志中的请求 ID、线程 ID、版本和时间，脱敏账号与凭据。记录未执行的测试和原因。发现新的重大问题时补充原始证据和最小复现。


## 补充风险

### U43 · P1 · 服务端容量退避与槽位

[Issue #64618](https://github.com/openai/codex/issues/64618) 为容量错误及长时间重试报告。项目可能将长时间无输出误判为任务死亡。复现可先通过测试替身模拟容量错误、重试等待、恢复成功、取消及最终失败。验证同一任务不重复提交、不重复扣费，等待期间槽位状态可见，取消后有界释放。实际服务端是否出现及重试时长需独立核实。

### U44 · P1 · 首轮之前项目归属读取不一致

[Issue #71190](https://github.com/openai/codex/issues/71190) 报告 thread/start 接受 projectId，首轮前 thread/read 却返回 null。仅项目实际使用 projectId 时适用。测试创建后立即读取、首轮完成后读取及进程重启。未核实前保留已确认的归属信息，不凭 null 删除映射。

## 可执行的 DEBUG 场景

### A. 启动与版本对照

- 只读记录实际服务进程路径、启动参数、运行用户和二进制版本。检查服务配置指向的文件与命令行查询的文件是否一致。输出时脱敏凭据。
- 在独立测试目录使用两个版本的可执行文件，分别记录 help 和 app-server help。按版本支持的命令导出协议 schema 到临时目录，比较请求、响应、通知及可选字段。
- 检查初始化、initialized、能力协商以及未知通知处理。记录启动失败、退出码、stderr、RPC 错误和回退结果。
- 通过标准为同一组配置在目标版本可启动，实际 cwd、权限、账号和回显来源可追溯。失败保留基线并定位原因。

### B. 多用户与会话隔离

- 使用两个隔离 Linux 测试用户，每个用户独立 HOME 和 Codex 实例。分别创建不同工作区与会话，在 Web 端快速切换。
- 在 A 运行时切换 B，再回 A，检查 thread、turn、item 和运行环境的绑定。再模拟同一用户账号变化、额度事件延迟、重连。
- 验证前后端都拒绝跨用户访问；列表过滤不能替代授权。检查每个账号的历史、额度、草稿与计费记录。不得使用真实用户凭据做破坏性测试。

### C. 重连与计费

- 在文本流、命令执行、审批等待、MCP 调用及最终完成前后分别断开 Web 连接，保持服务端任务运行。
- 恢复时记录历史页、重放通知、实时通知及各自 ID。用测试替身补充重复、乱序、缺 started、迟到 completed 和重复终态。
- 核对最终文本与历史一致。一个逻辑回复只产生一次计费流水，同一任务槽位只释放一次。状态未知时先查询，不自动重复提交。

### D. 权限与审批

- 准备只读、工作区可写、带链接的受保护目录。测试正常写入、别名访问和恢复后的访问，记录实际权限。
- 比较默认与显式审批设置，模拟独立审批、拒绝、取消及人工检查点。自动审查与人工检查点分别验证。
- 并发运行两个受限任务，先结束其中一个，确认另一任务仍能使用所需路径。禁止关闭沙箱来使测试通过。

### E. 配置热重载

- 仅在临时 CODEX_HOME 中设置测试权限 profile，记录目标版本支持的配置形式。使用显式 sandbox 启动测试线程。
- 运行期间修改测试配置，继续发送消息并恢复会话。核对是否出现 workspace requirements 错误，记录平台、配置和版本。
- 若复现，验证受支持配置下的最小修复和回滚。避免自动放宽权限；失败应结束或进入可恢复状态。

### F. 历史、子代理与删除

- 使用含图片、长工具输出、多子代理及中断记录的测试历史。比较分页、摘要、完整读取和重连。
- 测试 null、空数组、缺字段、截断数据、重复游标与未知 item。检查列表来源未知时的降级。
- 在所有者仍运行与释放后分别尝试归档或删除测试线程。核对服务器返回、项目记录和实际文件状态。只在测试 HOME 测试清理。
- 观察子代理和 MCP 进程退出后的 PID、所属 UID、内存和存活时间。区分仍在工作与异常残留。

### G. 槽位与长任务

- 两个槽位运行时提交第三任务，依次模拟排队、取消、超时、容量退避及自动审批等待。
- MCP 返回任务 ID 时跟踪原任务，不重新调用工具。进度通知不代表完成。
- 核查所有终态释放槽位且只释放一次，排队取消不会启动任务，失败不会扣最终回复费用。

## 交付给用户的 DEBUG 结果

按编号列出已存在、缺失、需人工确认及不适用项。每个缺陷附本地路径和行号、最小复现、实际与预期、修复范围和测试结果。说明哪些测试因权限、账号或环境限制未执行。只有确认目标版本行为且项目确实使用时才实施修复。
