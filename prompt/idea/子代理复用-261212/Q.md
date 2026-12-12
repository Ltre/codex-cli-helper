问；



	有个需求：确认子代理会不会每次都创建新的，还是会有机会复用之前的代理。看看到底有没有app server相关的支持能够读取到适合使用的旧的子代理。我在codex客户端看到的原生子代理是可以在一个会话中被反复调用多次的，不知道是基于原生子代理的名称还是其它数据来选择哪个子代理。

	codex答：
	查阅 App Server 公开文档与项目锁定版本生成的 `ClientRequest`、`ThreadItem`、`CollabAgentTool`。原生协作可通过线程 ID 向已有代理发消息、追问、恢复。没有可由网页独立发送的复用 RPC。


	————————————
	你怎么看？
	有没有曲线救国方案



答：





我的判断：**Codex 的回答基本正确，但结论还不够完整。实际上有两条曲线救国的路线，其中一条甚至不需要修改 Codex 官方组件。**

这里首先要区分三个概念：

1. **子代理类型（Agent Type）**：例如 `explorer`、`worker`、`reviewer`，定义这个代理的职责、模型及规则。
2. **子代理实例（Agent Instance）**：某次实际创建出来的代理，有自己的线程 ID 和历史上下文。
3. **子代理线程（Agent Thread）**：承载这个代理的实际 Codex 会话及其历史记录。

你在 Codex 客户端看到同一个子代理被反复调用，实际上主要是第二、第三个概念：**复用已经创建的代理实例及其线程，而不是根据代理名称重新创建一个。**

官方文档也明确区分了自定义 Agent 配置和运行中的 Agent Thread。

[image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

ChatGPT Learn



## **一、Codex 原生到底怎样复用子代理？**

我进一步核对了 Codex 官方源码中的多代理工具定义。

目前可以看到以下机制：

| 原生工具            | 作用           |
| --------------- | ------------ |
| `spawn_agent`   | 创建新的子代理      |
| `list_agents`   | 列出当前主会话树中的代理 |
| `send_input`    | 向已有代理发送输入    |
| `send_message`  | 向已有代理发送消息    |
| `followup_task` | 给已有代理安排后续任务  |
| `resume_agent`  | 恢复之前关闭的代理    |
| `wait_agent`    | 等待代理完成       |
| `close_agent`   | 关闭不再需要的代理    |

不同版本的多代理机制，工具名称和行为有所区别。

尤其有两个值得注意的地方：

- V1 的 `send_input` 可以指定已有 Agent ID；原生工具说明明确建议在后续任务高度依赖之前任务上下文时复用代理。
- V2 的 `followup_task` 可以指定已有代理的 ID 或规范任务名称；如果代理已经空闲，会触发新一轮任务，如果仍在运行，则会在适当的消息边界交付后续任务。

而 V2 的 `send_message` 主要是投递消息，本身不触发新一轮任务。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub+1



源码：

- [多代理工具定义](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/multi_agents_spec.rs?utm_source=chatgpt.com)
- [后续任务处理](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/multi_agents_v2/followup_task.rs?utm_source=chatgpt.com)
- [代理恢复机制](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/handlers/multi_agents/resume_agent.rs?utm_source=chatgpt.com)

### **名称究竟有什么作用？**

假设创建了一个：

```
agent_type = explorer
task_name = source_code_analysis
```

实际创建后得到：

```
thread_id = abc123
agent_role = explorer
agent_path = /root/source_code_analysis
```

这里：

- `explorer` 是代理类型。
- `source_code_analysis` 是任务标识。
- `abc123` 才是实际代理实例的线程身份。

因此，不能简单地认为两个代理都叫 `explorer`，就意味着它们是同一个代理。

**真正可靠的复用标识是 Agent Thread ID。**

## **二、Codex 的回答哪里正确，哪里不完整？**

Codex 说：

> 没有可由网页独立发送的复用 RPC。

这句话如果指的是「网页可以直接调用一个原生 `followup_task` RPC，把任务交给某个已有子代理」，那么是正确的。

但还有一个值得利用的地方：**App Server 本身提供了通用线程管理 RPC。**

官方 App Server 文档中有这些接口：

| App Server RPC      | 用途           |
| ------------------- | ------------ |
| `thread/list`       | 查找历史线程       |
| `thread/read`       | 读取线程信息       |
| `thread/resume`     | 恢复已有线程       |
| `turn/start`        | 向指定线程开始新一轮任务 |
| `thread/turns/list` | 查询线程历史       |
| `thread/items/list` | 查询线程中的具体项目   |

此外，`thread/list` 还支持：

- `sourceKinds: ["subAgent"]`：筛选子代理线程。
- `parentThreadId`：查找指定主线程的直接子线程。
- `ancestorThreadId`：查找主线程下的所有后代线程。

其中后两个过滤条件属于实验性接口，需要启用 `experimentalApi`。

[image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

ChatGPT Learn+2



这意味着：

**网页有机会通过 App Server 找到以前创建的子代理线程，再尝试恢复并向它发送新一轮任务。**

但是这里存在一个重要区别：

`thread/resume + turn/start` 是恢复一个 Codex 线程并继续对话，不等于原生 `followup_task`。

它未必能重新接入原来主线程的原生 Agent 协作管理关系，也不保证主线程能够自动收到这个子代理的完成通知。

因此，不能直接认定这条路径完全等价于原生子代理复用，需要在项目锁定的 Codex 版本上做验证。

## **三、我建议的三种曲线救国方案**

### **方案 A：让主代理自己复用已有子代理**

最推荐 · 改动最小

不要求 Web 直接调用子代理。

而是在主会话的规则或提示词中增加一项代理复用约定：

```
当任务需要调用子代理时：

1. 优先检查当前会话中是否存在职责相符的已有子代理。
2. 如果存在且上下文、运行环境和权限适合，优先复用原代理。
3. 使用 Codex 原生 send_input 或 followup_task
   向已有代理分配后续任务，不要重复创建。
4. 只有不存在合适代理、原代理不再适用或上下文不兼容时，
   才创建新的子代理。
5. 不再需要的代理应按原生生命周期机制关闭，
   避免无限积累。
```

这样实际流程是：

**主会话收到新任务**

**调用 list_agents**

检查已有代理及其状态

**判断是否存在合适代理**

存在

**followup_task**

复用旧代理

不存在

**spawn_agent**

创建新代理

优点：

- 完全使用 Codex 原生多代理能力。
- 保留原代理的历史上下文。
- 不需要开发新的 RPC。
- 不需要自己管理代理之间的消息传递。
- 不破坏原生子代理的状态管理。

缺点：是否复用仍由主模型决定，不是 Web 强制指定。

### **方案 B：利用 App Server 建立独立的持久化代理池**

适合以后增强

如果你希望 Web 自己能够明确指定：

「这次任务交给之前的图片分析代理，而不是重新创建。」

可以考虑建立一套独立的代理线程池。

注意，这里的代理不再是严格意义上的原生子代理，而是独立的 Codex 工作线程。

例如：

| 代理名称 | Thread ID | 职责     | 状态  |
| ---- | --------- | ------ | --- |
| 图片分析 | thr-001   | 商品图片分析 | 空闲  |
| 图片分析 | thr-002   | 商品图片分析 | 运行中 |
| 代码分析 | thr-003   | 代码审查   | 空闲  |
| 文件整理 | thr-004   | 文件分类   | 空闲  |

执行流程：

1. 第一次调用时，App Server 创建一个专用线程。
2. 系统记录 Thread ID、职责、运行环境及初始规则。
3. 下一次调用时，使用 `thread/resume` 恢复原线程。
4. 使用 `turn/start` 发送新任务。
5. 获取结果并返回主会话。
6. 保留该线程，供后续任务继续使用。

这套方案不需要使用 OpenAI Responses API，也不需要另起一套模型服务，仍然可以利用现有 Codex CLI / App Server。

但它与原生子代理有几个区别：

- 不自动属于原主会话的原生子代理树。
- 不自动参与主代理的 `list_agents`。
- 需要自己管理代理池、线程映射、任务状态和结果回传。
- 需要自己控制不同代理的工作目录、权限及并发。

如果以后要实现 Web 前台的「指定代理执行任务」，这条路线值得考虑。

### **方案 C：Web 记录原生子代理 ID，再让主代理定向复用**

这是我认为非常适合你当前系统的折中方案。

你的系统本来就会通过 App Server 接收 `ThreadItem`。

原生子代理调用产生的 `CollabAgentToolCall` 中，包含：

- `sender_thread_id`
- `receiver_thread_ids`
- `receiver_agents`
- `tool`
- `status`

因此，Web 可以监听并保存这些信息。

建立一张自己的代理记录表：

| 字段               | 用途     |
| ---------------- | ------ |
| `parentThreadId` | 主会话 ID |
| `agentThreadId`  | 子代理 ID |
| `agentRole`      | 代理类型   |
| `agentPath`      | 代理任务路径 |
| `agentNickname`  | 显示名称   |
| `lastStatus`     | 最近状态   |
| `lastUsedAt`     | 最近使用时间 |

之后，Web 可以展示主会话曾经调用过哪些代理。

用户再次发送任务时，Web 可以在隐藏提示词中附加：

```
本会话存在一个此前使用过的代码分析代理：

agentThreadId: abc123
agentRole: explorer

本次任务与该代理之前的工作存在关联。
请优先检查并复用这个代理，而不是重新创建。
如果不适合复用，请说明原因。
```

主代理收到消息后，使用自己的原生 `list_agents`、`send_input` 或 `followup_task` 完成真正的复用。

这样既可以让 Web 掌握代理历史，也不需要 Web 自己直接操作 Codex 内部的 Agent Control。

## **四、还有几个必须注意的坑**

**1. 不要无限保留代理。**

Codex 的已完成代理如果没有关闭，仍然会占用该会话的并发代理名额。官方配置有 `agents.max_concurrent_threads_per_session`。

[image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

ChatGPT Learn



建议保留少量常用代理，不再需要时关闭。

**2. 不要跨主会话随意复用。**

即使两个主会话都使用 `explorer`，也不应该默认共享同一个子代理。

至少需要匹配：

- Web账号；
- Linux运行环境；
- 主会话；
- 工作目录；
- 权限及模型配置。

**3. 代理名称不是唯一身份。**

不能仅仅通过 `explorer`、`worker` 这样的角色名称判断是不是同一个代理。

应当保存真实 Thread ID。

**4. 闲置不等于销毁。**

Codex 内部存在代理线程的闲置驱逐机制。官方源码还有专门测试验证：代理被闲置驱逐后，后续任务仍能通过原有机制恢复其历史上下文。[代理闲置驱逐与后续任务测试](https://github.com/openai/codex/blob/main/codex-rs/core/tests/suite/scenarios_agent_eviction_tests.rs?utm_source=chatgpt.com)。

所以不能简单地以「进程是否仍在内存中」判断代理能不能复用。

## **五、我的最终建议**

## **推荐实施路线**

第一阶段

**采用方案 A + C**

- Web 记录原生子代理 ID、角色、任务路径及状态。
- 主会话优先复用已有代理。
- 由 Codex 自己调用原生工具完成复用。
- 不增加新的 Agent RPC，不修改官方组件。

第二阶段

**验证方案 B**

- 实验 App Server 对历史子代理线程的独立恢复及继续执行。
- 如果可行，再考虑建立 Web 可直接选择的持久化代理池。
- 如果不满足原生子代理语义，则维持独立工作线程设计。

我建议暂时不要开发独立代理池，更不要为了实现这个功能去修改 Codex 的 Rust 内部代码。

**但我认为值得立即做一个小实验：同一个主会话连续发送两次需要相同职责的子任务，第二次明确要求复用第一次创建的子代理，观察&#x20;**`receiver_thread_ids`**&#x20;是否保持相同。**

然后再测试该代理完成任务、闲置驱逐、关闭以及主会话恢复后的表现。

这几个测试能直接回答你最关心的问题：到底能不能让 Web 套壳长期利用同一个原生子代理，而不是每次都重新创建。

我可以进一步帮你把这个实验整理成一份 Codex 专用的只读调查及验证提示词。




问；



	关于复用子代理的解决方案，总结成技术参考文档，我给codex参考




答：

	整理成一份可以直接交给 Codex 阅读的技术参考文档。重点是说明原生机制、可行的复用路径、架构建议、实验验证及限制，避免 Codex 把「复用子代理」误解成单纯按名称查找代理。

	建议把这份文档作为 Codex 的技术参考资料，而不是直接作为开发任务。尤其要让它先核对项目锁定的 Codex 版本，避免拿官方最新版的能力推断当前项目已经支持的功能。
	
	Codex 子代理复用机制与技术方案参考.md