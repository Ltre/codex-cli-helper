# Codex 子代理复用机制与技术方案参考

**文档性质：** 技术参考 / 可行性研究  
**适用项目：** codex-cli-helper  
**目的：** 为后续实现子代理复用能力提供技术依据，不代表授权立即修改代码。

---

## 一、需求背景

目前需要确认 Codex CLI 的原生子代理是否支持跨任务复用，以及能否通过 App Server 找到、恢复和继续使用之前创建的子代理。

在原生 Codex 客户端中，同一个主会话可以多次调用之前使用过的子代理，不一定每次都创建新的代理。

期望实现：

1. 相同或高度关联的任务，优先复用之前创建的合适子代理。
2. 尽可能保留子代理原有的历史上下文、工作成果和职责。
3. 只有不存在合适的代理、原代理不适用或无法恢复时，才创建新代理。
4. 尽量利用 Codex CLI 和 App Server 已有能力，不修改 Codex 官方组件，不依赖额外的 OpenAI API。
5. 尽可能让 Web 前台能够识别、记录和展示历史子代理。

## 二、基本概念与身份识别

必须区分以下三个概念：

| 概念 | 含义 | 示例 |
|---|---|---|
| Agent Type / Role | 代理类型、职责定义 | explorer、worker、reviewer |
| Agent Instance | 实际创建出来的代理实例 | 某次创建的代码分析代理 |
| Agent Thread | 承载代理的 Codex 线程及历史上下文 | thread_id=abc123 |

例如：

一次创建代理后：

- agent_role：explorer
- task_name：source_code_analysis
- agent_path：/root/source_code_analysis
- thread_id：abc123

其中：

- explorer 代表代理职责。
- source_code_analysis 代表任务标识。
- agent_path 代表代理在协作树中的路径。
- thread_id 才是识别实际代理实例的关键标识。

**不得仅凭 Agent Type、Nickname 或 Task Name 判断两个代理是否为同一个实例。应优先使用真实 Thread ID。**

## 三、Codex 原生多代理机制

根据 Codex 官方源码中的多代理工具定义，存在以下相关机制。具体工具暴露情况取决于 Codex 版本及 MultiAgentVersion。

| 原生工具 | 主要作用 |
|---|---|
| spawn_agent | 创建新的子代理 |
| list_agents | 查询当前主会话树中的代理 |
| send_input | 向已有代理发送输入 |
| send_message | 向已有代理发送消息 |
| followup_task | 向已有代理分配后续任务 |
| resume_agent | 恢复此前关闭的代理 |
| wait_agent | 等待代理完成 |
| close_agent | 关闭不再需要的代理 |

### 3.1 不同版本的行为区别

**V1：**

- spawn_agent 创建子代理并返回 Agent ID。
- send_input 可以向已有 Agent ID 发送输入。
- 原生工具说明明确建议：如果后续任务高度依赖之前任务的上下文，应优先复用已有代理。
- resume_agent 支持通过 ID 恢复此前关闭的代理。

**V2：**

- spawn_agent 支持 task_name。
- send_message 用于向已有代理发送消息，但本身不触发新一轮任务。
- followup_task 可以给已有代理分配后续任务；如果代理空闲，会触发新一轮任务，如果正在运行，则在适当的消息边界交付。
- list_agents 可以查询当前主会话树中的代理。

**V3：**

- send_message 使用 WakeWorker 投递模式，可以唤醒已有子代理。
- 具体投递及唤醒行为与 V2 不完全相同。

注意：不能将这些工具的行为混为一谈，也不能假设项目锁定版本同时支持所有工具。

### 3.2 原生复用的关键

原生复用的核心是：

1. 找到之前创建的代理。
2. 获取其真实 Thread ID。
3. 向这个已有代理发送输入或后续任务。
4. 由 Codex 内部机制处理消息投递、线程恢复、状态管理和结果回传。

因此，复用不是重新创建一个同类型代理，而是继续使用已有代理实例。

## 四、App Server 可利用的能力

目前需要重点考察以下 App Server 通用线程接口：

| RPC | 作用 |
|---|---|
| thread/list | 查询线程 |
| thread/read | 读取线程信息 |
| thread/resume | 恢复已有线程 |
| turn/start | 向指定线程启动新一轮任务 |
| thread/turns/list | 查询线程历史轮次 |
| thread/items/list | 查询线程中的项目 |

其中 thread/list 值得重点研究。

公开接口涉及以下筛选条件：

- sourceKinds：可以筛选 subAgent 类型的线程。
- parentThreadId：筛选指定主线程的直接子线程。
- ancestorThreadId：筛选指定主线程的后代线程。

部分过滤能力属于实验性接口，需要确认是否在项目锁定版本中存在，并检查 experimentalApi 等启用条件。

### 4.1 可能的曲线救国路径

如果项目锁定版本支持上述接口，可以尝试：

1. 使用 thread/list 查找指定主线程以前创建的子代理线程。
2. 根据 sourceKinds、parentThreadId 或 ancestorThreadId 缩小范围。
3. 结合线程信息、历史内容和业务记录，判断哪个代理适合当前任务。
4. 使用 thread/resume 恢复对应线程。
5. 使用 turn/start 向该线程发送后续任务。
6. 检查是否能够继续保留原有上下文。

但是必须明确：

**thread/resume + turn/start 不等同于原生 followup_task 或 send_input。**

目前不能保证通过这套通用 RPC 恢复的子代理仍然完整参与原主会话的原生 Agent 协作管理。

特别需要验证：

- 是否保留原来的父子线程关系。
- 是否保留原来的 Agent 身份和协作树归属。
- 主会话能否通过原生 list_agents 重新看到它。
- 子代理完成后能否正常向主会话报告结果。
- 状态、并发限制及闲置驱逐机制是否正常。
- 是否会意外创建一个与原子代理脱离关系的普通线程。

因此，该方案只能作为实验方向，不能直接作为生产环境中的原生子代理复用实现。

## 五、推荐方案：原生代理复用 + Web 侧代理记录

建议优先采用方案 A + C 的组合。

核心原则：

**Web 负责记录和识别代理，Codex 主代理负责通过原生多代理工具完成实际复用。**

不要求 Web 自己实现原生 Agent Control。

### 5.1 Web 侧记录原生子代理

App Server 实时事件中，重点关注：

**CollabAgentToolCall**

其中可以获取：

- sender_thread_id
- receiver_thread_ids
- receiver_agents
- tool
- status

**SubAgentActivity**

重点关注：

- agent_thread_id
- agent_path
- kind

Web 可以通过这些事件识别：

- 哪个主线程创建了哪个子代理。
- 子代理的真实 Thread ID。
- 代理对应的角色、昵称和路径（有数据时）。
- 代理最近一次活动及状态变化。

### 5.2 建议的数据结构

可以建立一份独立的子代理记录表。

| 字段 | 用途 |
|---|---|
| web_user_id | Web 用户隔离 |
| runtime_id | Linux 运行环境标识 |
| codex_instance_id | Codex 实例标识 |
| parent_thread_id | 主会话 Thread ID |
| agent_thread_id | 子代理 Thread ID |
| agent_role | 子代理职责 |
| agent_path | 原生代理路径 |
| agent_nickname | 显示名称 |
| last_status | 最近观察到的状态 |
| last_task_summary | 最近任务摘要 |
| created_at | 创建时间 |
| last_used_at | 最近使用时间 |

数据表应建立适当索引，至少能够通过：

runtime_id + codex_instance_id + parent_thread_id + agent_thread_id

定位具体代理。

注意：

- agent_thread_id 是核心身份标识。
- agent_role 和 agent_nickname 主要用于展示和职责匹配。
- agent_path 是协作树中的路径，不应替代 Thread ID。
- last_status 是最近观察到的状态，不一定是实时权威状态。

### 5.3 复用流程

第一次调用：

1. 主代理调用 spawn_agent。
2. Web 从 App Server 事件中捕获子代理信息。
3. 保存 Thread ID、Role、Path 和所属主会话。
4. 持续更新其活动状态。

第二次调用：

1. Web 查询当前主会话下记录的历史子代理。
2. 根据职责、任务关联性和状态筛选候选代理。
3. 将候选代理的信息作为内部上下文提示交给主代理。
4. 主代理调用 list_agents 确认实际代理状态。
5. 如果适合复用，调用原生 send_input 或 followup_task。
6. 如果不适合复用，再调用 spawn_agent。
7. Web 根据后续事件更新记录。

内部提示示例：

```text
当前主会话存在一个以前创建的子代理：

agent_thread_id: abc123
agent_role: explorer
agent_path: /root/source_code_analysis

该代理曾经负责相关代码分析工作。

请优先检查该代理是否仍然存在、状态是否允许复用，
以及之前的工作上下文是否适合当前任务。

如果适合，请优先通过 Codex 原生多代理工具复用该代理。
如果不适合，再创建新的子代理。

不得仅凭角色名称判断两个代理是同一个实例。
```

注意：上述提示只是复用建议，不是强制指定机制。实际复用仍由主代理根据原生工具能力决定。

## 六、备选方案：建立独立持久化代理池

如果未来希望 Web 可以直接选择某个历史代理并向其发送任务，可以考虑建立独立的持久化代理池。

这种方案使用 App Server 的通用线程接口，不再完全依赖原生子代理协作工具。

例如：

| 代理名称 | Thread ID | 职责 | 状态 |
|---|---|---|---|
| 图片分析 | thr-001 | 图片分析 | 空闲 |
| 图片分析 | thr-002 | 图片分析 | 运行中 |
| 代码分析 | thr-003 | 代码审查 | 空闲 |
| 文件整理 | thr-004 | 文件整理 | 空闲 |

工作流程：

1. 首次创建专用 Codex 线程。
2. 保存 Thread ID、职责、运行环境及必要配置。
3. 再次调用时恢复原线程。
4. 发送新一轮任务。
5. 获取结果。
6. 保留线程供后续任务使用。

但这属于独立工作线程池，不应与原生子代理混淆。

主要代价：

- 需要自行维护代理池。
- 需要自行管理状态和并发。
- 需要处理任务结果回传。
- 需要管理工作目录及权限。
- 不自动享有原生子代理树中的全部协作能力。
- 需要额外验证线程恢复后的配置继承及上下文完整性。

除非未来确实需要 Web 直接选择代理，否则暂时不建议实施。

## 七、生命周期与特殊情况

需要区分以下状态：

| 情况 | 处理原则 |
|---|---|
| 代理正在运行 | 判断能否追加消息或安排后续任务 |
| 代理已完成但仍存在 | 优先检查是否可以复用 |
| 代理闲置被驱逐 | 检查原生恢复及消息投递机制 |
| 代理已关闭 | 检查对应版本是否支持 resume_agent |
| 代理不存在 | 创建新代理 |
| 代理上下文不适合当前任务 | 创建新代理 |
| 代理处于中断状态 | 先确认是否能安全恢复，不应盲目复用 |

特别注意：

1. 闲置驱逐不一定代表代理历史已经丢失。
2. 线程从内存中卸载，不一定意味着线程已经销毁。
3. 已完成代理如果仍保持打开状态，可能继续占用并发代理名额。
4. 不再需要的代理应通过原生生命周期机制关闭。
5. 不应通过 Web 自己维护的状态字段代替 Codex 实际状态。

## 八、权限与隔离要求

本项目需要特别注意不同运行环境之间的代理隔离。

代理记录必须至少受到以下维度约束：

- Web 用户。
- Linux 运行环境。
- Codex 实例。
- 主会话 Thread ID。

不得仅凭相同的代理角色或名称跨主会话、跨 Linux UID 复用。

默认情况下，一个主会话只复用自己协作树中的子代理。

不得为了实现代理复用而破坏现有 Linux 用户权限隔离。

## 九、实验验证清单

在正式设计或开发之前，建议先完成以下实验。

### 实验 1：同一代理连续执行任务

1. 在一个主会话中创建 explorer 子代理。
2. 记录其 receiver_thread_ids。
3. 等待第一次任务完成。
4. 再提交一项与第一次任务高度相关的任务。
5. 明确要求主代理复用已有代理。
6. 检查第二次调用是否仍然使用相同的 Thread ID。

验收标准：

两次任务使用相同的 receiver_thread_ids，且能够保留之前的上下文。

### 实验 2：不同任务职责匹配

分别创建 explorer、reviewer 等不同职责的代理。

再次分配相关任务，观察主代理能否根据职责和历史上下文选择正确的代理。

### 实验 3：代理闲置驱逐

1. 创建子代理并完成任务。
2. 等待其闲置。
3. 触发线程闲置驱逐。
4. 再次向原代理发送后续任务。
5. 检查是否恢复了原有上下文。

重点观察是否创建了新线程。

### 实验 4：关闭后恢复

验证项目锁定版本中的 resume_agent 是否能够恢复此前关闭的代理，以及恢复后是否仍能正常接收后续任务。

### 实验 5：App Server 直接恢复

独立测试：

1. thread/list 是否能够查找到历史子代理。
2. sourceKinds 是否支持 subAgent。
3. parentThreadId 和 ancestorThreadId 是否可用。
4. thread/resume 是否成功。
5. turn/start 是否能够继续执行。
6. 是否保留原有父子关系及主会话协作能力。

### 实验 6：主会话恢复

关闭并重新打开主会话，检查：

- 原生 list_agents 是否能识别历史代理。
- Web 的代理记录是否仍然有效。
- 原有代理是否可以继续使用。
- 是否出现重复代理或错误归属。

## 十、推荐实施顺序

### 第一阶段：原生复用能力验证

暂不修改项目代码。

确认项目锁定版本中：

- 多代理工具的实际名称及参数。
- list_agents 的查询范围。
- send_input / send_message / followup_task 的行为。
- resume_agent 的适用条件。
- 代理闲置驱逐及恢复机制。

### 第二阶段：Web 侧记录

在不改变原生代理行为的前提下：

- 监听 CollabAgentToolCall。
- 监听 SubAgentActivity。
- 保存代理与主会话的关联。
- 维护代理状态及最近使用记录。

### 第三阶段：提示主代理优先复用

在不增加新的原生 RPC 的前提下：

- 将合适的历史代理信息提供给主代理。
- 提示其优先检查并复用已有代理。
- 保留原生工具的最终决策权。

### 第四阶段：评估独立代理池

只有在确认原生方案无法满足 Web 直接指定代理的需求后，再评估方案 B。

---

## 十一、开发约束与注意事项

1. 优先使用 Codex CLI 和 App Server 已有能力。
2. 不修改、不替换 Codex 官方多代理组件。
3. 不自行模拟原生 Agent Control。
4. 不将普通线程恢复等同于原生子代理恢复。
5. 不将 Agent Type、Nickname 或 Task Name 当作唯一身份。
6. 不跨 Linux 用户、运行环境或主会话随意复用。
7. 不因为 Web 记录中存在某个 Thread ID，就认定该代理当前仍然可用。
8. 对实验性 App Server 接口必须先确认项目锁定版本的支持情况。
9. 代理复用失败时，应安全回退到创建新代理，不得影响主会话正常执行。
10. 所有实现均应保持现有权限隔离、会话管理及实时回显机制。

## 十二、参考源码

以下为 Codex 官方源码参考，具体实现时必须以项目锁定版本为准。

- 多代理工具定义：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/src/tools/handlers/multi_agents_spec.rs

- 原生代理恢复：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/src/tools/handlers/multi_agents/resume_agent.rs

- 原生消息发送：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/src/tools/handlers/multi_agents_v2/send_message.rs

- 后续任务处理：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/src/tools/handlers/multi_agents_v2/followup_task.rs

- 消息投递机制：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/src/tools/handlers/multi_agents_v2/message_tool.rs

- Agent Control：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/src/agent/control.rs

- 闲置驱逐及恢复测试：
  https://github.com/openai/codex/blob/d5532b08a11d1af132be7c9e268511aac65172a8/codex-rs/core/tests/suite/scenarios_agent_eviction_tests.rs

---

## 十三、当前技术结论

**首选：原生子代理复用 + Web 侧记录。**

由 Web 记录历史代理的真实身份和相关信息，由 Codex 主代理利用原生多代理工具完成复用。

**备选：App Server 独立线程恢复。**

可以研究 thread/list、thread/resume、turn/start 等接口，但必须验证它们是否能够满足原生子代理协作关系的要求。

**暂不建议：独立持久化代理池。**

除非未来明确要求 Web 能够直接指定和管理代理，否则不值得提前增加一套代理生命周期管理系统。

当前最重要的工作是完成第一阶段的只读源码核对和实验验证，再决定是否进入开发阶段。