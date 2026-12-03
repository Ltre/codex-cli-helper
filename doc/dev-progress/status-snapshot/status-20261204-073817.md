# Codex CLI Web Monitor 开发进度总表

> 2026-12-04T07:05:38+08:00：收到加固版Linux外部复验，F-01/F-02按报告范围通过；三个配套脚本兼容并保持代码不变。仅补首次密码恢复说明，真实Root创建/Deploy登录及部署尚未执行。

## 当前产品状态

| 项目 | 当前记录 |
| --- | --- |
| 规范/计划 | [主规范](../../prompt/idea/master/系统完整需求与技术规范-v1.0.md)、[三轮计划](../../prompt/routemap/Codex-CLI-Web-Monitor-三轮开发计划-v1.0.md)、[覆盖](../../prompt/routemap/Codex-CLI-Web-Monitor-验收与需求覆盖-v1.0.md) |
| 预算 | 最多3轮，每轮120分钟，续作不重置；原可知预检13分08秒保留，续接03:17:19至本次收尾实际时段另记R01/日志；答疑和等待净用时无法精确分离 |
| 当前轮次 | R01 BLOCKED_ENV，已有部分主体源码/构建及普通用户测试；当前先等用户脚本验收与后续登录条件 |
| 轮次计数 | 0/3；BLOCKED_ENV=1，NOT_STARTED=2，其余0 |
| 主验收 | 0/68；NOT_RUN=68，其余0；15补充未完成，局部原型测试不推广为完整主项PASS |
| 实际分支/HEAD | dev/2612-s1-TRY / b5e1b9dc6ea640c8b8bad3ed29f73b83483f9875；本次起始已有账号工具/文档/记录及用户prompt差异，均保留；暂存区为空，无Git写入 |
| 证据 | [本次复验与兼容核对](../acceptance/20261204-Deploy-external-加固复验与配套脚本兼容核对.md)、[恢复步骤](../../tool/create-deploy-user/TEST-STEPS.md)、[日志](../dev-log/dev-20261204.md)、[QA](../../prompt/QA-log/QA-20261204.clog) |

## 轮次状态

| 轮次 | 主要目标 | 实现状态 | 验收状态 | 证据/接续 | 最后更新 |
| --- | --- | --- | --- | --- | --- |
| R01 | VPS主要功能可用、网盘基本可用 | BLOCKED_ENV | NOT_RUN | [原型/权限验证](../acceptance/20261203-R01-auto-受限部署与主体原型验证.md)；新授权、G0/多UID/浏览器及剩余功能待完成 | 2026-12-03 04:56:48 +08:00 |
| R02 | 批量文件、监听恢复及安全补强 | NOT_STARTED | NOT_RUN | 现行计划第7节，不自动跨轮 | 2026-12-03 04:56:48 +08:00 |
| R03 | 完整首版网盘、交互与总验收 | NOT_STARTED | NOT_RUN | 现行计划第8节 | 2026-12-03 04:56:48 +08:00 |

## 当前活动任务与交接检查点

| 字段 | 当前检查点 |
| --- | --- |
| 当前条目/类型 | DEPLOY-COMPANION-20261204；外部加固复验归档、配套脚本兼容核对及R-01说明修正，非新产品轮 |
| 授权/前置 | 本次只核对manage-services/delete/cleanup与已加固创建脚本的兼容性，明确不扩展排查。用户实际Root创建/登录确认后再部署；不碰防火墙 |
| 仓库/基线 | E:/Workspaces/github/Ltre/codex-cli-helper；dev/2612-s1-TRY；HEAD b5e1b9dc6ea640c8b8bad3ed29f73b83483f9875；起始已有未提交差异，暂存区为空；本次逐文件原字节基准.local/task-snapshots/deploy-companion-review-20261204 |
| 已完成 | 外部create 051e12e4、manage ae2b0eed与本地SHA吻合，报告归档；三个配套脚本路径/政策/调用阶段兼容，四个sh均未改；仅工具README/TEST补R-01首次密码恢复说明 |
| 权限范围 | 固定Gateway启停、root维护的客户创建/固定项目服务与Worker/项目日志/限定站点入口；不加root/sudo/docker组，不给任意Shell或systemctl，不碰防火墙 |
| 固定测试端口 | 13577客户页面+客户API同源；24688管理页面+管理API同源。root部署模板预置外端口及回环3210/3211，但当前未执行模板/开放监听；产品双入口监听/路由待后续适配 |
| 报告与验证边界 | 外部F-01/F-02隔离正负向、原子替换/故障样本及语法/visudo PASS已关联准确SHA，未独立重跑；本地只做内容兼容性核对。真实Root创建、密码、sudo、SSH、删除/清理和部署NOT_RUN |
| 未完成/后续适配 | 用户账号创建/删除实测；后续再核现场Gateway/Node/G0/双UID和业务。客户helper只建Linux身份返回workerPrepared=false，manager后续须另准备Worker/健康后绑定；不能直接用旧原型当完整产品 |
| 最后成功动作/资源 | 本地四个脚本字节未变、三版政策匹配、安装入口和端口兼容；R-01说明已补并保留历史。无SSH、产品命令、待接手进程或端口 |
| 秘密/禁止 | SSH配置只引用.local/remote-test/ssh-connection.json，本次未读；不改根AGENTS/README/PROMPT-INIT，不做Git写入/业务开发/防火墙修改 |
| 下一条具体动作 | 用户在已审核可信Root源码目录执行sh create-deploy-user.sh；若账号已建但首次密码未完成，无论失败阶段由Root执行passwd codex-web-deploy。然后新Deploy登录执行sh check-deploy-user.sh反馈，确认后再用私有连接信息续接部署，不重跑旧临时清空脚本 |
| 状态/完成条件 | 本次兼容核对完成，无需继续改造脚本；等待真实Root创建及Deploy登录检查。产品仍BLOCKED_ENV、0/3、0/68，15项补充未完成；不把源码或隔离测试当部署通过 |
| 证据 | [本次复验与兼容核对](../acceptance/20261204-Deploy-external-加固复验与配套脚本兼容核对.md)、[恢复步骤](../../tool/create-deploy-user/TEST-STEPS.md)、[日志](../dev-log/dev-20261204.md)、[QA](../../prompt/QA-log/QA-20261204.clog) |

历史用户决定继续按有效顺序执行；旧“R01未恢复/尚无源码”属于早期快照，不据此重置本轮。当前原型及测试不是产品交付验收，核心指引保持不变。

最新证据：[旧账号实查与临时脚本](../acceptance/20261203-旧Deploy-auto-现场核验与临时清理脚本.md)。临时脚本不依赖同目录其他源码，只针对已核对旧状态；其他UID使用发布目录时停止，保留用户已有prompt文件改动。

当前验证边界见[12月4日报告](../acceptance/20261204-Deploy-external-创建脚本可信源与原子发布复核.md)及[加固决定](../../prompt/routemap/change-requests/20261204-Deploy可信源码与原子发布加固.md)。不重跑已清理旧账号的临时脚本；本轮主体和产品0/3、0/68不变。
