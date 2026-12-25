问：


	有没有办法通过本codexch系统对外反代出完备的web api，我要给我的家居硬件中控使用，希望API具备chatgpt完备的推理能力


答：


可以，而且我认为这是 CodexCH 很有价值的一个扩展方向：把 CodexCH 变成一个可供外部设备和应用调用的 AI 推理服务平台。

你的家居硬件中控不需要直接连接 OpenAI，也不需要安装 Codex CLI。它只需要连接 CodexCH 提供的 API，就可以使用后端运行环境中的 Codex 能力。

但这里有一个重要区别：
- 不是简单地把 Codex CLI 的命令行包装成 HTTP 接口。
- 而是建立一套完整的 AI API 网关，向外提供会话、推理、工具调用、任务管理、实时响应等能力。
我建议将它定位为：

CodexCH AI Gateway（对外 AI 服务网关）
一、整体架构
家居硬件中控
语音中控、智能屏、家庭自动化主机、其他客户端
HTTPS / WebSocket / SSE
CodexCH AI Gateway
新增能力

对话 API


推理 API


工具调用 API


实时事件 API




现有 CodexCH Gateway
账号、运行环境、权限、任务槽位、认证及计费管理
Codex CLI / App Server
原生模型推理、上下文、工具调用及任务执行

核心原则：尽量复用现有 Codex CLI 和 App Server，不另外开发一套模型推理引擎。
二、能提供什么级别的 AI 能力？
这里需要把「Codex 推理能力」和「ChatGPT 产品全部功能」区分开。

Codex App Server 本身就是 OpenAI 为深度集成 Codex 而提供的接口，官方明确将它用于构建自己的客户端，包含认证、会话历史、审批和实时 Agent 事件。

ChatGPT Learn+1

建议对外提供以下能力：
能力	支持方向
多轮对话	支持
长上下文及历史会话恢复	支持
不同模型选择	支持
推理强度选择	支持
流式输出	支持
工具调用及多步骤任务	支持
MCP 工具及外部服务	支持
任务中断、继续、状态查询	支持
图像输入及理解	取决于模型及接口
图像生成	取决于模型及工具配置
网络搜索	需要相应工具能力
语音输入及输出	需要额外语音服务
ChatGPT 全部内置功能	不能直接保证
例如，家居中控可以发出：
帮我分析一下客厅过去三天的温湿度变化，结合天气情况，判断是否需要开启除湿机。

Codex 可以：
1. 理解自然语言需求。
2. 判断需要调用哪些工具。
3. 通过 MCP 或其他工具读取温湿度、天气数据。
4. 分析历史数据。
5. 给出结论。
6. 在获得授权后调用智能家居控制接口。
这已经不只是一个聊天 API，而是一个具备工具使用能力的 Agent API。

官方 App Server 支持 thread/start、thread/resume、turn/start、turn/steer 等原生操作，也支持增量事件和工具调用审批。

ChatGPT Learn

三、我建议对外提供两种 API 形态
第一种：标准化对话 API

让家居中控能够像调用普通 AI 服务一样使用。

例如：
POST /api/ai/v1/chat/completions
Authorization: Bearer YOUR_API_TOKEN
Content-Type: application/json


{
  "environment": "SG_TX",
  "model": "auto",
  "reasoning_effort": "high",
  "messages": [
    {
      "role": "user",
      "content": "分析客厅温湿度并提出建议"
    }
  ],
  "stream": true
}


这里的接口格式可以兼容常见的 Chat Completions 调用习惯，但底层由 Codex App Server 执行。

第二种：完整 Agent API

供需要控制复杂任务的客户端使用。

建议支持：
接口	功能
POST /threads	创建会话
GET /threads	查询会话
GET /threads/{id}	获取会话详情
POST /threads/{id}/turns	发送任务
POST /threads/{id}/steer	向执行中的任务追加指令
POST /threads/{id}/interrupt	中断任务
GET /threads/{id}/events	SSE 实时事件
GET /tasks/{id}	查询任务状态
POST /approvals/{id}	处理工具执行审批
GET /models	查询可用模型
两种接口共享同一套会话和任务管理机制，避免重复开发。
四、家居硬件最重要的是工具调用能力
我认为这是整个项目最值得投入的地方。

建议在 CodexCH 中建立一个独立的「外部工具注册中心」，让家居中控可以向 AI 提供自己的工具。

例如：
家庭中控工具集
get_temperature
只读

get_humidity
只读

set_light_state
写操作

set_air_conditioner
写操作

lock_door
高风险


建议通过 MCP 或 App Server Dynamic Tools 接入。

这样以后不只是家居中控，其他硬件、移动应用、自动化程序也可以接入。

需要特别设计工具权限：
- 读取类工具可以按授权自动执行。
- 普通控制操作可以按设备策略授权。
- 门锁、燃气、电源等高风险操作必须有独立安全确认。
- AI 不能因为推理判断就绕过硬件中控自身的安全规则。
五、几个不能忽略的技术边界
1. App Server 不等于 OpenAI 公共 API。

它提供的是 Codex 原生 Agent 协议，而不是完整的 ChatGPT Responses API。外部 API 网关需要负责协议转换、会话管理和错误处理。

2. 不能保证所有 ChatGPT 模型和功能都能调用。

模型可用性取决于当前 Codex CLI 版本、账号订阅权限及工作区策略。

3. 订阅认证与 API Key 计费必须区分。

Codex 使用 ChatGPT 订阅认证时，遵循对应订阅的使用权限；使用 API Key 则走 OpenAI API 独立计费，不能将两者混为一谈。官方也明确提醒，不要将 Codex 执行能力暴露在不可信或公共环境中。

ChatGPT Learn+1

4. 外部接口不能直接暴露 App Server。

官方 WebSocket 传输目前仍属于实验性、不受支持的接口形态，远程监听尤其需要认证和 TLS。因此建议：
- App Server 继续留在服务器本机，通过 stdio 或 Unix Socket 通信。
- CodexCH AI Gateway 负责对外 HTTPS、SSE 和 WebSocket。
- 每个外部客户端使用独立 API Token。
- API Token 绑定允许使用的客户、运行环境、模型和工具权限。
- 设置速率限制、并发限制及用量统计。
参考：Codex App Server 官方文档。
六、我建议增加的产品模块
AI API 网关
建议新增

CodexCH 设置界面或后台独立管理模块
API 密钥
创建、吊销、权限管理

模型管理
模型及推理强度

工具管理
MCP、硬件工具

API 用量
请求、Token、任务统计



七、我想进一步确认一个关键架构选择
你希望家居中控使用的 AI 能力属于哪一种？
1. AI 服务使用哪个运行环境？
专用 AI 运行环境

为家居中控单独分配运行环境、账号及会话，避免干扰日常 Codex 开发。

复用现有运行环境

直接使用已有环境及账号，节省资源，但需要做好会话隔离。

可配置选择

每个 API Token 可以绑定不同运行环境。


2. 家居中控的对话数据如何隔离？
与对应运行环境共享 Codex 会话及上下文
独立会话空间，但复用同一运行环境的 Codex 实例
完全独立的 AI 会话及运行环境

确认选择
我个人倾向于专用 AI 运行环境、独立会话空间、复用现有 Codex 执行引擎。这样既能充分利用 Codex 的推理能力，又不会让家庭设备的日常对话污染你的开发会话。



问：




	不用到会话这么复杂，就像API中转站那样提供多种协议的API，像之前我用到的这种&#x20;
	```
	http://api.readyserver.ai/v1/models
	http://api.readyserver.ai/v1
	```

	只要给个基本地址就行了，然后根据通用协议传递参数，甚至能完美填写到我在家居中控设备的hermes里



答：



明白了。那我前面把事情设计复杂了。

你要的不是一个新的 Agent 工作台，也不是让家居中控管理 Codex 会话。

**你要的是在 CodexCH 上建立一个类似 ReadyServer 的 API 中转站。**

对外只暴露一个 API 基础地址和访问密钥，客户端按照通用协议调用即可。

例如在 Hermes 中填写：

```plaintext
Base URL: https://你的域名/v1
API Key: 你的API密钥
Model: gpt-6.2
```

然后 Hermes 就把 CodexCH 当成一个普通的模型 API 服务商使用。

不需要让 Hermes 知道：

- Codex CLI 是什么。
- App Server 是什么。
- Linux 运行环境是什么。
- 会话如何管理。
- OpenAI 账号如何登录。

这些全部由 CodexCH 内部处理。

## **一、协议应该怎么设计？**

我建议采用**一个基础地址，兼容多种协议**，而不是每种协议单独部署一个服务。

**统一 API 基础地址**

`https://ai.example.com`

**OpenAI Chat Completions**

`/v1/chat/completions`

Hermes 优先适配

**OpenAI Responses**

`/v1/responses`

完整推理优先

**模型列表**

`/v1/models`

**Anthropic Messages**

`/v1/messages`

**统一认证、模型路由、账号选择、额度管理、流式输出**

具体协议建议：

| 协议                      | 目标客户端             | 优先级 |
| ----------------------- | ----------------- | --- |
| OpenAI Chat Completions | Hermes、自定义硬件      | 高   |
| OpenAI Responses API    | 支持 Responses 的客户端 | 高   |
| Anthropic Messages      | Claude 协议兼容客户端    | 中   |
| Gemini API              | Google 协议兼容客户端    | 后续  |

这里有一个技术上的重要区别：

OpenAI 已经将 Responses API 作为更适合新项目的接口，它支持更完整的推理、多轮交互、工具调用及多模态能力。

[image](https://www.google.com/s2/favicons?domain=https://developers.openai.com\&sz=32)

OpenAI API+1



而 Hermes 的自定义 OpenAI 兼容 Provider 明确支持 `/v1/chat/completions`。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



因此，我建议两个协议都做，但不要简单地把 Responses API 降级转换成 Chat Completions 后再处理所有请求。

**内部应该有统一的推理执行层，外部各协议分别适配，尽可能保留原协议的能力。**

## **二、一个关键问题：Codex 推理与普通模型 API 不完全相同**

这里必须避免一个架构误区。

Codex CLI 并不是简单的模型 HTTP 客户端。它内部还有 Agent Loop，负责：

- 多轮推理。
- 工具调用及结果回填。
- 上下文压缩。
- 任务状态管理。
- 继续执行及中断。
- 模型推理与工具执行协调。

OpenAI 官方对 Codex 的架构介绍也明确区分了模型推理层和 Agent Loop。

[image](https://www.google.com/s2/favicons?domain=https://openai.com\&sz=32)

OpenAI



因此有两种实现路线：

| 路线         | 工作方式                              | 特点                          |
| ---------- | --------------------------------- | --------------------------- |
| 模型 API 反代  | 将请求转发至兼容的 Responses API 上游        | 更接近传统模型中转站                  |
| Codex 推理适配 | 通过本机 App Server 调用 Codex 原生 Agent | 使用现有 Codex 账号和完整 Agent 执行能力 |

如果你的目标是复用 CodexCH 已登录的 ChatGPT 账号及其订阅额度，我更倾向于第二种。

但它不是简单的透明反代，需要把 App Server 的 Agent 执行结果适配成客户端要求的协议。

尤其要注意：Hermes 自己也有 Agent Loop。如果让 Codex 在服务器内部执行完整工具循环，再把结果返回 Hermes，就可能形成两层 Agent Loop。需要明确工具调用由谁负责，不能把两套工具执行机制混在一起。

## **三、Hermes 应该怎样填写？**

理想情况下，完成 OpenAI 兼容接口后：

**Hermes 自定义 Provider**

Provider

custom

Base URL

`https://ai.example.com/v1`

&#x20;复制

API Key

sk-codexch-xxxxxxxx

Model

实际开放的模型 ID

预期使用方式

Hermes 官方支持这种自定义 API 地址配置。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



## **四、CodexCH 内部应该尽量简单**

我不建议把这件事做成一个庞大的 API 管理平台。

第一版只需要：

1. 一个统一 API 基础地址。
2. API Key 创建、禁用和权限管理。
3. `/v1/models` 动态返回当前可用模型。
4. Chat Completions 和 Responses 两种协议。
5. 根据 API Key 绑定的运行环境选择执行身份。
6. 流式输出。
7. 复用现有 Token 统计、奶粉计费和并发任务管理。
8. 支持 API 请求超时、中断、断线恢复及错误返回。

API Key 不应该直接暴露 Linux 用户、OpenAI 账号或 App Server 的认证凭据。

另外，OpenAI 官方明确提醒不要将 Codex 执行能力暴露给不可信或公共环境。因此建议先只允许经过认证的可信设备访问，并使用 HTTPS、独立密钥、速率限制及工具权限控制。

[image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

ChatGPT Learn



## **五、我认为现在需要确定的核心边界**

你说的「完备的推理能力」，我理解为：

**希望家居中控调用的不是一个只会文字续写的模型，而是能够真正发挥 Codex 所使用模型的推理能力。**

但这里有一个必须明确的区别：你是否还希望把 Codex 的 Agent 工具执行能力也暴露出去？

**A. 纯模型推理 API**

提供模型推理、长上下文、流式响应、工具调用协议。具体工具由 Hermes 自己执行。

**B. 完整 Codex Agent API**

除了模型推理，还允许服务器端 Codex 自主调用工具、执行多步骤任务并返回结果。

**C. 两者兼容**

普通模型 API 和完整 Agent API 都提供，客户端根据需要选择。

确认

我倾向于 C，但必须把两种执行模式分开，不能为了协议兼容而牺牲 Codex 原生推理能力。




问：




	不是选A/B/C的问题。你可能理解错我意思了。我意思就是给出的纯推理模型API，推理能力要和chatgpt模型的水准完全一致。我并不需要服务器端执行codex任务。最好一定不要在服务端执行codex任务，不然又要占用服务器更多资源，还会产生额度浪费，只用到LLM能力就行了



答：




这次理解准确了。你要的是**纯 LLM 推理代理（Inference Proxy）**，不是 Agent 服务，也不是 Codex 任务执行服务。

而且，这个定位会让整个项目简单很多。

## **一、正确的架构应该是这样**

**Hermes / 家居中控 / 其他 API 客户端**

按照 OpenAI、Anthropic 等通用协议发送请求

**CodexCH LLM Gateway**

纯推理

- API 协议适配
- 身份认证及账号选择
- 模型与推理参数映射
- 流式响应转发
- Token 统计
- 限流及错误处理

**OpenAI 模型推理服务**

只进行模型推理，不启动 Codex CLI / App Server

明确禁止：

- 不启动新的 Codex CLI 进程。
- 不创建 Codex 会话。
- 不执行 Codex Agent Loop。
- 不占用现有任务槽位。
- 不调用服务器端文件操作或代码执行工具。
- 不因为一次 API 请求而创建一个 Codex 任务。

这样，家居中控发送一个请求，服务器只负责转发推理请求并返回模型结果。

## **二、最关键的问题：如何复用 ChatGPT 账号的模型能力？**

这里有两条不同的技术路线。

| 路线                  | 认证方式             | 费用及额度              |
| ------------------- | ---------------- | ------------------ |
| OpenAI Platform API | API Key          | 独立 API 计费          |
| ChatGPT/Codex 认证网关  | ChatGPT OAuth 凭据 | 使用相应 Codex 订阅及额度规则 |

OpenAI 官方已经提供 Gateway 接入机制，支持将 ChatGPT 登录凭据用于第一方 OpenAI 推理网关，模型请求转发至 `chatgpt.com/backend-api/codex`。这与你希望复用现有账号的方向相关。

[image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

ChatGPT Learn



但需要区分：

- 这不是普通的公开 OpenAI API。
- 不能直接把 `auth.json` 当作通用 API Key。
- 需要遵循官方 Gateway 协议及认证要求。
- 必须验证该推理接口是否支持你需要的纯文本、多模态及推理参数。
- 不能假设所有 ChatGPT 模型和功能均可通过该接口获得。

如果采用 Platform API，则 ChatGPT 订阅与 API 计费是分开的。

[image](https://www.google.com/s2/favicons?domain=https://help.openai.com\&sz=32)

OpenAI Help Center+1



**我建议优先研究官方 ChatGPT 认证 Gateway 路线，再考虑 API Key 作为备用提供商。**

## **三、怎样保证推理质量与 ChatGPT 一致？**

这是你的核心要求。

不能仅仅做到「返回了 GPT 模型的回答」，而应尽量保证：

1. 使用相同的模型标识及可用模型版本。
2. 正确传递 reasoning effort。
3. 正确传递 temperature、top_p 等受支持参数。
4. 保留模型支持的上下文长度。
5. 不擅自截断输入。
6. 不注入额外的 Agent 系统提示词。
7. 不把模型推理结果进行二次改写。
8. 正确处理多模态输入和输出。

需要说明：即使模型相同，也不代表与 ChatGPT 网页端每次生成结果完全一致，因为 ChatGPT 产品可能有自己的系统指令、工具、上下文和推理配置。

但可以追求**同等模型底层能力，而不是自行降级成一个简化聊天模型**。

## **四、建议支持的协议**

| 协议                      | 接口                     | 定位        |
| ----------------------- | ---------------------- | --------- |
| OpenAI Responses        | `/v1/responses`        | 首选，完整推理参数 |
| OpenAI Chat Completions | `/v1/chat/completions` | Hermes 兼容 |
| OpenAI Models           | `/v1/models`           | 模型列表      |
| Anthropic Messages      | `/v1/messages`         | 后续兼容      |
| Gemini GenerateContent  | `/v1beta/models/...`   | 后续兼容      |

第一期只做 OpenAI Responses、Chat Completions 和 Models 即可。

## **五、对 CodexCH 的影响**

我建议把它作为一个完全独立的轻量服务模块：

- 复用现有账号认证管理，但不干扰 Codex CLI 正在使用的认证状态。
- API Token 独立于 Web 登录 Token。
- 每个 API Token 可绑定指定 OpenAI 账号及运行环境。
- Token 统计沿用现有业务统计体系，但增加 API 请求来源维度。
- 不占用 Codex 任务槽位。
- 不创建会话，不污染现有会话列表。
- 不影响原生回显。

还有一个关键的资源约束：纯推理请求虽然不占用 Codex 任务槽位，但仍然会消耗模型额度、网络带宽和服务器代理资源，需要独立设置并发及速率限制。

**我的最终建议：把这个项目定义为 CodexCH 的 LLM API 中转服务，而不是 Codex API 服务。**

这两个名字看似相近，架构却有本质区别。

下一步最值得研究的不是先写 API，而是验证官方 ChatGPT Gateway 能否稳定提供你需要的纯模型推理能力，以及多账号认证能否安全地独立路由。这个问题解决了，后面的 API 兼容层就相对简单了。




问；


		

	你提到“OpenAI 官方已经提供 Gateway 接入机制，支持将 ChatGPT 登录凭据用于第一方 OpenAI 推理网关，模型请求转发至 `chatgpt.com/backend-api/codex`。  ”

	那么通过这种渠道实现API中转，需要开发者认证吗




答：



**不一定需要开发者认证，但要区分两种情况：**

1. **使用 OpenAI 官方 Gateway 功能：** 官方文档没有要求网关开发者必须先申请 OpenAI API 开发者资质或单独注册开发者应用，才能配置这一类网关。
2. **将它做成 CodexCH 对外提供的公共 API 中转服务：** 目前官方文档没有明确授予任何人将 ChatGPT 订阅认证凭据集中收集、转发给第三方客户使用的权限。不能把官方支持 Gateway 配置，直接理解成允许商业化或公开转售订阅额度。

### **官方机制具体是什么？**

OpenAI 现在有正式的 Gateway 接入文档：

[Connect to a gateway — 官方文档](https://learn.chatgpt.com/docs/enterprise/connect-to-a-gateway?gateway-auth=oauth\&utm_source=chatgpt.com)

其中明确支持：

- 网关接收客户端请求。
- 转发至 `https://chatgpt.com/backend-api/codex`。
- 将用户的 ChatGPT 认证凭据转发给 OpenAI。
- 保留 `ChatGPT-Account-ID` 等必要请求头。
- 由 OpenAI 识别用户身份并应用相应的推理权限及使用限制。

  [image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

  ChatGPT Learn+1



### **对 CodexCH 有什么影响？**

我建议把问题分成三个层次：

| 事项                       | 判断                            |
| ------------------------ | ----------------------------- |
| 自己搭建网关供自己使用              | 官方提供了相应接入机制                   |
| 企业内部授权成员通过网关使用           | 官方有明确的企业 Gateway 部署指引         |
| CodexCH 将个人订阅额度集中转发给外部客户 | 需要额外确认 OpenAI 的授权及服务条款，不能默认允许 |

尤其值得注意：官方 Gateway 文档还要求网关为不同开发者分别认证、管理权限和使用限制，而不是无差别共享一个账号。

[image](https://www.google.com/s2/favicons?domain=https://learn.chatgpt.com\&sz=32)

ChatGPT Learn



### **我的建议**

暂时不要先投入开发。

先确认一个关键问题：**OpenAI 是否允许 CodexCH 将通过 ChatGPT OAuth 获得的推理能力，封装成独立的第三方 API 服务，供家庭硬件等外部客户端调用？**

如果没有明确授权，我不建议把整个项目建立在 `chatgpt.com/backend-api/codex` 这个内部推理入口之上。

可以继续研究官方支持的企业 Gateway 部署方式，或者使用 OpenAI Platform API 作为合规的公开 API 上游。




问：



	那不用官方gateway还有什么办法




答：



这条路线值得深入研究。实际上，它比直接包装 Codex CLI 命令更接近你的目标。

我先纠正一个容易混淆的地方：

**Codex CLI 内部确实存在独立的模型请求层，可以与上层 Agent Loop 分离。**

也就是说，理论上可以复用 Codex 的模型请求、认证和流式响应处理，而不启动完整的 Codex Agent，不创建会话，也不执行工具。

这不是让 Hermes 调用 `codex exec`，而是研究 Codex 自己如何向模型服务发送请求。

## **一、先看 Codex CLI 内部的真实架构**

OpenAI 官方技术文章《Unrolling the Codex agent loop》明确说明：Codex CLI 使用 Responses API 执行模型推理，Agent Loop 则负责组织多轮推理和工具执行。

[image](https://www.google.com/s2/favicons?domain=https://t.co\&sz=32)

OpenAI



**Codex CLI**

**Agent Loop（本次不需要）**

会话、工具调用、审批、任务调度、上下文管理

不启用

我们希望直接复用下面这一层

**Model Client / Codex API**

- 模型请求构造
- Responses API 通信
- 认证凭据注入
- SSE 流式响应解析
- 错误及重试处理

**OpenAI 推理服务**

这个分层不是推测，官方源码确实存在独立的 `codex-api`、`codex-client` 和 `codex-core` 模块。

## **二、真正值得研究的源码模块**

根据 OpenAI 当前公开的 Codex 仓库，关键不是 `codex-cli` 命令入口，而是下面这些 Rust 模块。

**Codex 源码模块**

官方开源

**1.&#x20;**`codex-api`

核心

Responses API 请求构造、HTTP 请求、认证头注入、SSE 解析、错误映射。

[查看官方源码说明](https://github.com/openai/codex/blob/main/codex-rs/codex-api/README.md?utm_source=chatgpt.com)

**2.&#x20;**`codex-client`

核心

底层 HTTP Transport、连接、重试和传输处理。

**3.&#x20;**`codex-model-provider`

重要

模型提供商配置、认证模式、模型路由及 Provider 能力。

[查看 Provider 配置源码](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/lib.rs?utm_source=chatgpt.com)

**4.&#x20;**`codex-core`**&#x20;中的 Model Client**

选择性参考

模型会话客户端、认证恢复、请求元数据及流式推理编排。需要剥离 Agent Loop 相关依赖。

[查看 Model Client 源码](https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs?utm_source=chatgpt.com)

官方 `codex-api` README 有一个特别重要的说明：

它本身是供 `codex-core` 使用的 wire-level 层，负责请求和响应；更高层才负责认证刷新和业务逻辑。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



这意味着我们有机会直接复用底层通信实现，而不必引入整个 Codex Agent。

## **三、实际调用链是什么？**

ChatGPT 登录模式下，Codex CLI 使用的模型推理地址是：

```plaintext
https://chatgpt.com/backend-api/codex/responses
```

使用 OpenAI API Key 时，则使用：

```plaintext
https://api.openai.com/v1/responses
```

这是 OpenAI 官方工程文章明确披露的两种调用路径。

[image](https://www.google.com/s2/favicons?domain=https://openai.com\&sz=32)

OpenAI



我们研究的重点是第一种。

**CodexCH LLM Gateway**

收到 Hermes 的 OpenAI 兼容请求

解析模型、输入、推理强度及流式参数

**Codex 原生推理通信层**

- 获取对应账号认证凭据
- 构造 Responses 请求
- 添加必要的请求元数据
- 建立 HTTP/SSE 连接

ChatGPT Codex 推理服务

将模型响应事件转换为客户端协议

**Hermes 收到模型推理结果**

注意：这里的请求路径和认证机制属于 Codex 内部使用方式。公开源码证明了它们的存在，但不等于 OpenAI 承诺第三方可以长期依赖这些接口。

## **四、三种具体实现方式**

这里有三条技术路线，复杂度差异比较大。

### **方案 A：直接复用 Codex Rust 源码模块**

我最推荐研究

新建一个独立 Rust 服务，例如：

`codexch-llm-bridge`

它只引入必要的 Codex 源码模块：

- `codex-api`
- `codex-client`
- `codex-model-provider`
- 必要的认证及协议类型

不引入：

- `codex-app-server`
- Agent Loop
- `codex-exec`
- 文件操作及终端执行模块
- Codex 会话管理模块

优点：

1. 最大程度复用官方模型通信实现。
2. 不需要启动 Codex CLI 任务。
3. 不占用现有 Codex 并行任务槽位。
4. 不需要创建 `thread` 或 `turn`。
5. 可以自行实现兼容 OpenAI 的 HTTP API。
6. 可以独立升级和测试。

缺点：

- Codex 源码模块不是专门发布给第三方使用的稳定 SDK。
- 需要处理 Rust workspace 依赖。
- 官方更新时需要同步相关源码。
- 认证模块可能依赖 Codex 内部的配置和状态管理。
- 需要自行确认 ChatGPT 认证模式下的必要请求元数据。

尤其不能简单地复制一个 `codex-api` 目录就认为完成了。它的依赖关系必须经过实际编译验证。

### **方案 B：从 Codex CLI 可执行程序中提取模型调用能力**

例如研究 CLI 启动参数、内部模块、动态库和调用入口，尝试让外部程序直接调用。

不建议

主要问题：

- CLI 没有承诺公开稳定的独立推理函数接口。
- 可能需要启动完整 CLI 运行时。
- 版本升级时容易出现内部符号或接口变化。
- 不容易彻底排除 Agent Loop 和任务状态管理。

如果最终还是通过命令行启动 Codex 来获得回答，就很容易重新引入你明确不需要的资源消耗。

### **方案 C：独立实现 Codex Responses 协议客户端**

自己使用 Rust 或 Python 实现：

- OAuth 凭据读取。
- HTTP 请求构造。
- Responses JSON 序列化。
- SSE 流解析。
- 错误处理。
- 重试及超时。

可作为备选

优点是架构轻量、依赖少。

缺点是需要自己跟踪 Codex 上游的认证和请求协议变化，容易遗漏一些看起来不起眼但实际重要的请求头、模型路由参数及上下文元数据。

**我的判断：A 为主，C 作为逐步剥离内部依赖的方向。**

也就是说，第一阶段尽量复用官方实现，待确认哪些模块是真正必要的，再考虑建立自己的稳定通信层。

## **五、最难的不是发送 HTTP 请求，而是认证**

这部分需要特别谨慎。

Codex CLI 的认证不只是把 `auth.json` 里的字符串放进：

```http
Authorization: Bearer ...
```

就结束了。

还可能涉及：

- ChatGPT OAuth access token。
- Token 过期与刷新。
- 账号身份标识。
- 订阅及工作区身份。
- 必要的请求头。
- 模型权限及服务端路由。
- 请求失败后的认证恢复。

因此，建议把认证层设计成独立模块：

```plaintext
CodexCH LLM Gateway
    |
    +-- API Token Manager
    |
    +-- Account Credential Manager
    |       |
    |       +-- OpenAI Account A
    |       +-- OpenAI Account B
    |       +-- OpenAI Account C
    |
    +-- Codex Inference Client
            |
            +-- Request Builder
            +-- Auth Provider
            +-- HTTP Transport
            +-- SSE Parser
```

每个外部 API Token 可以绑定一个允许使用的 OpenAI 账号。

这里需要注意：如果 Token 刷新会改变本地认证文件，必须采用并发安全的凭据更新机制，不能让两个 API 请求同时刷新并覆盖彼此的认证状态。

另外，CodexCH 已经在讨论多账号认证存储。这两个项目应当共享同一套安全的账号凭据管理基础设施，但**不能共享正在运行的 Codex CLI 进程状态**。

## **六、纯推理 API 如何处理工具调用？**

你说不需要服务器执行 Codex 任务，这一点需要贯彻到底。

假设 Hermes 发送一个带有工具定义的请求：

```json
{
  "model": "gpt-6.2",
  "tools": [
    {
      "type": "function",
      "name": "get_temperature",
      "description": "读取客厅温度"
    }
  ],
  "input": "客厅现在多少度？"
}
```

正确的纯推理网关应该：

1. 把工具定义交给模型。
2. 模型决定是否调用工具。
3. 将模型生成的工具调用结果返回给 Hermes。
4. Hermes 自己执行 `get_temperature`。
5. Hermes 将工具结果作为下一轮输入发送给网关。
6. 网关再次调用模型，返回最终回答。

**CodexCH 只负责模型推理，不执行工具，也不负责 Agent Loop。**

这样才能避免双重 Agent Loop 和服务器端资源浪费。

这也是为什么我建议第一阶段优先支持 OpenAI Responses API，随后再做 Chat Completions 兼容层。

## **七、与现有 CodexCH 的整合方式**

我建议新服务独立运行，但复用现有系统的基础设施。

| 现有能力             | 是否复用      |
| ---------------- | --------- |
| Linux 客户隔离       | 复用        |
| OpenAI 多账号凭据管理   | 复用基础设施    |
| Web 客户权限         | 复用        |
| Token 消耗统计       | 复用统计体系    |
| 奶粉计费             | 复用计费机制    |
| Codex 任务槽位       | **完全不使用** |
| Codex App Server | **不启动**   |
| Codex 会话数据库      | **不使用**   |
| 原生会话回显           | **不涉及**   |

有一个值得额外考虑的地方：现有 Token 统计是按 Web 客户、运行环境、会话、任务等业务维度组织的。API 中转请求可以增加 `source=llm_api`，建立独立的 API 请求记录，同时继续汇总到客户及运行环境的统计中。

这样不会污染原有 Codex 会话统计。

## **八、必须先做的技术验证**

我不建议直接开始开发完整 API 网关。先做一个很小的原型，验证四件事：

| 验证项目       | 通过标准                                |
| ---------- | ----------------------------------- |
| 独立模型调用     | 不启动 Codex CLI / App Server，也能获得推理结果 |
| ChatGPT 认证 | 能使用指定账号的现有认证凭据                      |
| 推理参数       | reasoning effort、模型选择等参数能正确传递       |
| 流式响应       | 能稳定解析并向客户端转发完整 SSE 事件               |

还要特别测试：

- 多账号并发调用。
- Token 自动刷新。
- 认证失败与额度耗尽。
- 上下文超过常规长度。
- 工具调用返回。
- 图片输入。
- 模型切换。
- 上游接口变更后的兼容性。

其中最关键的是：**证明模型请求确实不需要创建 Codex Thread，也不需要启动 Agent Loop。**

如果上游 ChatGPT 推理接口强制要求某些 Codex 内部会话元数据，我们还需要判断这些元数据能否以纯推理请求的方式满足，而不能悄悄引入完整任务执行机制。

## **九、我的最终技术判断**

**CodexCH 纯推理 API 中转**

值得验证

# **技术上可行**

基于 Codex 开源源码分离模型通信层，建立独立推理服务。

| 维度                  | 判断         |
| ------------------- | ---------- |
| 独立于 Agent Loop      | 可行         |
| 不启动 Codex CLI       | 可行         |
| 不占任务槽位              | 可行         |
| 复用官方 Responses 请求实现 | 可行         |
| 复用 ChatGPT OAuth 认证 | 技术上值得验证    |
| 长期稳定性               | 取决于内部接口兼容性 |
| 对外提供订阅额度中转          | 需要单独确认授权   |

官方参考资料：

1. [OpenAI：Unrolling the Codex agent loop](https://openai.com/index/unrolling-the-codex-agent-loop/?utm_source=chatgpt.com)——最重要，解释模型推理与 Agent Loop 的分离。
2. [Codex：codex-api README](https://github.com/openai/codex/blob/main/codex-rs/codex-api/README.md?utm_source=chatgpt.com)——独立模型通信模块。
3. [Codex：Model Client 源码](https://github.com/openai/codex/blob/main/codex-rs/core/src/client.rs?utm_source=chatgpt.com)——模型客户端实现。
4. [Codex：Model Provider 配置](https://github.com/openai/codex/blob/main/codex-rs/model-provider-info/src/lib.rs?utm_source=chatgpt.com)——认证、模型提供商及通信配置。

**我建议下一步不是写需求文档，而是先做一次 Codex 上游源码专项研究。**

重点回答三个问题：

1. `codex-api` 能否在完全脱离 `codex-core` Agent Loop 的情况下独立编译和调用？
2. ChatGPT OAuth 认证模式能否独立完成模型推理及 Token 刷新？
3. 能否构造不依赖 Codex Thread、Turn、工具执行和 App Server 的纯 Responses 请求？

这三个问题如果全部通过，就有条件开发一个真正轻量的 CodexCH LLM Gateway，而不是再套一层 Codex CLI。

还有一个边界必须保留：源码开放不代表 ChatGPT 订阅授权了第三方 API 中转。即使原型技术验证通过，对外提供服务之前，仍需确认 OpenAI 对相应认证用途及额度共享的授权。




问：



	选择：Codex CLI 内部模型调用接口 方案
	**直接复用 Codex Rust 源码模块**  

	并自动随官方SDK更新
	遇到更新时，由这个方案写的服务可以在后台点击 更新并重启，随后在codexch开放的API立即生效



答：



这个方向可以确定。我建议将它正式定位为：

**CodexCH LLM Bridge：基于 OpenAI Codex 官方 Rust 源码模块构建的独立纯推理 API 服务。**

你新增的「自动随官方更新」也应该作为核心设计，而不是后期再补的升级功能。

不过，有一个技术细节需要先明确：Codex 仓库中的 `codex-api`、`codex-client` 等是官方 Rust Workspace 内部 Crate，并不是一个具有稳定语义版本和兼容承诺的独立 SDK。官方仓库使用 Cargo Workspace 管理这些模块。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub+1



因此，准确的实现方式是：

- 跟踪 OpenAI 官方 Codex GitHub 仓库。
- 定期识别官方源码更新。
- 获取对应版本的源码及依赖。
- 编译我们自己的 LLM Bridge。
- 通过后台人工点击更新并重启，使新版本生效。

**不是直接把官方 SDK 当作一个普通 Cargo 依赖，等待&#x20;**`cargo update`**&#x20;就能完成升级。**

## **一、整体架构**

**Hermes / 家居中控 / 外部 API 客户端**

OpenAI、Anthropic 等兼容协议

**CodexCH LLM Gateway**

独立纯推理服务

- API 协议适配
- API Key 认证
- 账号凭据管理
- 模型路由
- 流式响应
- Token 统计

**Codex Rust Inference Modules**

从官方源码构建的独立推理通信层

- codex-api
- codex-client / 必要 HTTP 模块
- codex-model-provider
- 必要认证及协议依赖

**OpenAI 推理上游**

**官方源码更新管理器**

后台管理

检查更新 → 获取源码 → 编译 → 验证 → 发布 → 重启 → 回滚

这里有一个必须坚持的架构边界：

LLM Gateway 不依赖现有 Codex CLI 进程，也不启动 App Server，不创建 Thread、Turn，不执行 Agent Loop。

它只负责模型推理请求。

## **二、官方源码自动更新机制**

我建议分成两个独立动作：

- **检查更新：** 自动发现官方是否有新版本，不改变正在运行的服务。
- **更新并重启：** 管理员主动点击后，下载、编译、验证并切换新版本。

**后台：LLM Bridge 管理**

当前运行版本

正常运行

**CodexCH LLM Bridge**

官方源码基线：commit `abc123…`（示意）

官方最新兼容版本

**发现新版本**

新版本状态

等待管理员更新

**官方源码**

openai/codex

**编译产物**

独立版本管理

**验证及回滚**

安全切换

**检查更新**

**更新并重启**

后台界面概念示意，非实际功能。

### **更新执行流程**

1. **获取官方更新**

   获取 OpenAI Codex 仓库最新稳定发布或经过筛选的提交，记录 Git Commit SHA。
2. **源码同步**

   获取完整 Workspace 中必要的 Crate、Cargo.lock、构建文件及依赖。
3. **编译新版本**

   在独立构建目录编译，不覆盖当前正在运行的程序。
4. **兼容性验证**

   检查认证、模型请求、推理参数、SSE 流、错误处理及多账号并发。
5. **发布新版本**

   验证通过后，将新二进制及版本元数据安装到独立版本目录。
6. **重启服务**

   平滑停止旧进程、切换版本并启动新进程。API 基础地址保持不变。
7. **失败自动回滚**

   新进程启动或健康检查失败，恢复上一稳定版本。

### **一个重要补充：不能盲目追踪 GitHub main**

我建议采用：

**官方稳定 Release 优先，必要时允许管理员选择经过验证的官方 Commit。**

原因是 OpenAI 的内部 Crate 可能随时调整接口、依赖、认证实现甚至拆分模块。上游 main 编译成功，不等于适合生产环境。

因此，后台应同时显示：

- 当前运行 Commit。
- 官方最新 Release。
- 可用更新 Commit。
- 上游变更摘要。
- 本项目适配状态。
- 最近一次成功更新。
- 上次失败及回滚原因。

## **三、版本管理和目录设计**

建议使用独立的版本目录，不要直接覆盖程序。

```plaintext
/opt/codexch-llm-bridge/
├── current -> releases/版本号/
├── releases/
│   ├── 版本A/
│   │   ├── llm-bridge
│   │   └── build-info.json
│   └── 版本B/
│       ├── llm-bridge
│       └── build-info.json
├── source/
│   └── codex/
├── build/
├── staging/
├── state/
└── logs/
```

其中：

- `releases`：保存编译好的历史版本。
- `current`：当前实际运行版本。
- `source`：官方源码及固定 Commit。
- `build`：编译缓存。
- `staging`：新版本临时构建及验证。
- `state`：服务配置、版本状态及运行数据。
- `logs`：更新和服务运行日志。

建议至少保留最近 5 个成功发布的版本。

**更新不得覆盖认证凭据、API Key、客户配置及 Token 统计数据。**

### **重启时的请求处理**

因为你希望 API 能够持续提供服务，建议：

- 更新编译期间，旧版本继续服务。
- 正式切换时，短暂进入更新状态。
- 已有推理请求允许完成，或者在达到维护超时后明确返回可重试错误。
- 不得静默丢弃 SSE 流。
- 新版本健康检查通过后，API 恢复正常。
- 更新失败立即回滚。

另外，API 请求不能依赖进程内的临时数据来保存长期状态。这样重启不会丢失 API Key、账号绑定及统计记录。

## **四、自动更新还必须考虑官方源码许可证**

这是直接复用官方 Rust 源码时不能遗漏的事情。

Codex Rust Workspace 当前声明 Apache-2.0 许可证。

[image](https://www.google.com/s2/favicons?domain=https://github.com\&sz=32)

GitHub



实施时应当：

- 保留必要的 LICENSE、NOTICE 和版权声明。
- 检查实际引入的第三方依赖许可证。
- 记录每次构建对应的官方 Commit。
- 不将 OpenAI 官方源码修改后冒充官方发行版本。
- 区分官方源码和 CodexCH 自行开发的代码。

另外，源码许可与 ChatGPT 订阅认证及推理服务的使用授权是两件独立的事情。采用官方开源源码，并不会自动获得将 ChatGPT 订阅额度转发给第三方的授权。

## **五、我建议现在就确定的技术约束**

| 项目         | 最终方向                           |
| ---------- | ------------------------------ |
| 开发语言       | Rust                           |
| 基础源码       | OpenAI 官方 Codex Rust Workspace |
| 更新方式       | 自动检查，管理员手动更新并重启                |
| 更新基线       | 官方稳定 Release / 固定 Commit       |
| 编译方式       | 独立构建，不影响运行版本                   |
| 部署方式       | 独立版本目录、原子切换                    |
| 历史版本       | 至少保留最近 5 个成功版本                 |
| 更新失败       | 自动回滚                           |
| API 地址     | 更新前后保持不变                       |
| 推理方式       | 纯 LLM 推理                       |
| Codex CLI  | 不启动                            |
| App Server | 不启动                            |
| Agent Loop | 不使用                            |
| 任务槽位       | 不占用                            |
| 统计         | 复用现有 Token 统计体系                |

## **六、还有一个我建议提前处理的问题：官方源码适配层**

不要把 Codex 官方源码和 CodexCH 自己的 API 网关逻辑全部混在一起。

建议采用：

```plaintext
codexch-llm-bridge/
├── upstream/
│   └── codex-rs/
│       └── 官方源码（固定 Commit）
│
├── crates/
│   ├── inference-engine/
│   │   └── 官方模型通信能力适配
│   │
│   ├── auth-adapter/
│   │   └── 认证及账号凭据适配
│   │
│   ├── protocol-openai/
│   │   └── OpenAI 协议
│   │
│   ├── protocol-anthropic/
│   │   └── Anthropic 协议（后续）
│   │
│   └── gateway/
│       └── HTTP API、权限、限流、统计
│
└── Cargo.toml
```

这套结构有一个好处：

官方源码更新时，主要处理 `inference-engine` 和 `auth-adapter` 的兼容性，不需要每次都重写整个 API 网关。

**但必须先通过依赖裁剪验证：如果官方模块实际上必须引入&#x20;**`codex-core`**&#x20;的部分运行时，不能为了追求目录结构好看而强行删除依赖。**

## **七、我的最终建议**

这项技术路线可以确定为：

**官方 Codex Rust 源码复用 + 独立纯推理服务 + 后台可控源码升级 + 自动健康检查与回滚。**

不过，在正式开发之前，仍然有一道技术门槛：先证明最小推理模块可以脱离 Agent Loop 独立构建，并使用合法授权的认证方式完成纯推理。

如果这一步成立，后面的版本管理和 API 网关就有了可靠基础。

我建议把后台更新设计成一个真正的独立运维模块，而不是简单放一个 `git pull && cargo build && systemctl restart` 按钮。后者一旦碰到上游破坏性改动，很容易把整个 API 服务更新坏。

**最终体验应该是：官方源码有新版本 → 后台显示更新 → 管理员点击「更新并重启」→ 自动构建、验证、切换 → Hermes 和家居中控继续使用原来的 API 地址。**





