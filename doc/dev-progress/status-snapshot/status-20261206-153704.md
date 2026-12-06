# Codex CLI Web Monitor 开发进度总表

> 2026-12-05T21:57:35+08:00：R01 四项修正与 Worker 模板已发布，原报错的 UID1004 隔离检查通过。处于真实客户主链复验，PARTIAL、0/3、主项0/80。

## 当前产品状态

| 项目 | 当前记录 |
| --- | --- |
| 有效定义 | [三轮计划](../../prompt/routemap/Codex-CLI-Web-Monitor-三轮开发计划-v1.0.md)、[覆盖80主项](../../prompt/routemap/Codex-CLI-Web-Monitor-验收与需求覆盖-v1.0.md)、[十项变更](../../prompt/routemap/change-requests/20261205-十项反馈修复与主体交互补齐.md) |
| 轮次/预算 | 最多3轮、原每轮120分钟预算不重置；本次跨度包含等待/root操作/网络恢复，不宣称是净开发时或所有历史仍在预算内 |
| 实现 | R01 PARTIAL；后台账号/受管Linux/审计、三栏、会话交互/模型/图片/额度基础、CLI/Worker外层隔离、目录回收挂载修正已实现并发布 |
| 验收 | 0/80：原70保留+TEN十项；局部Linux21/21、前端11/11、Chrome7/7、真实元数据/扫描/部署PASS；完整主项与人工仍待验 |
| 分支/HEAD | dev/2612-s2 / b771c2f369f58fdda5c417a093c0394497791b98；起始干净，本次未提交产品与记录，保留用户提示词差异 |
| 线上版本 | eb95e47e39694053ac369569940c1cc8，Gateway PID73208 active，双 HTTP200，五产物哈希同本地，UID1004 Worker 隔离检查通过 |
| 关键入口 | [自动验收](../acceptance/20261205-R01-auto-十项修复与服务器CLI复核.md)、[工单0003](../tickets/202612/[处理中]0003-R01主体交互与客户管理复验.md)、[交互说明](../codex-interaction.md)、[客户清理](../../tool/manage-customer-user/README.md) |

## 轮次状态

| 轮次 | 主要目标 | 实现状态 | 验收状态 | 入口 |
| --- | --- | --- | --- | --- |
| R01 | 主要功能可用、VPS实测、网盘基本可用 | PARTIAL | NOT_RUN | 本次自动记录/工单；本人登录与G0/多UID主链待验 |
| R02 | 图像矩阵、技能/隔离、增量恢复/额度细节 | NOT_STARTED | NOT_RUN | 有效计划本次增补；不自动跨轮 |
| R03 | 完整首版网盘与交互/总验收 | NOT_STARTED | NOT_RUN | 原计划及80项覆盖 |

计数：DONE=0、PARTIAL=1、NOT_STARTED=2，其余0；0/3。主项PASS=0、FAIL=0、BLOCKED=0、NOT_RUN=80，SUP-01～15保留待完整验证。

## 当前活动任务与交接检查点

- 任务TEN-OPERATIONS，R01续作，十项执行/验收与交接。用户旧/新同发即执行，1～7新版优先，8～10本次原文；第10条正式属于本项目，不再仅作demo背景。
- 仓库E:/Workspaces/github/Ltre/codex-cli-helper；分支/HEAD见上。可靠起始字节快照在忽略目录.local/task-snapshots/ten-20261205-135622/before，初始干净；跨机器以HEAD+未提交交付差异恢复，不能假定这些改动已提交。逐文件增删见当日QA/日志。
- 有效限制：不改根AGENTS/README/PROMPT-INIT；不Git暂存/提交/推送/切分支；SSH资料仅引用.local/remote-test/ssh-connection.json，不入日志；只用自己的Linux UID/CODEX_HOME，不能复制别人认证；不直接删除现有客户。本人TOTP/密码/密钥不发聊天。
- 已完成：上述源码/页面/脚本，用户root两次校验更新，find参数故障修复；最终五SHA和双入口健康；UID1003真实扫描18项、绑定阻断，无删除。PID与文件哈希是本次快照，接手先现场复核，不假定长期不变。
- root已安装manage-services（57aee6…）及修正manage-customers（e893bda…），0700/root所有，Deploy不能读改属设计；create-deploy-user已同步当前配套源码，无待安装root补丁。未来服务器先同步整组，再按准备阶段执行。
- 现场：测试进程已清理、Deploy无Codex测试进程；没有Agent预览隧道/后台测试监听待清理。用户自己的前台SSH隧道不由Agent关闭。两个previous备份保留；UID1004在登记中出现，来源未独立确认，未删除或重建。
- 未完成：真实已登录客户模型回合/图片/停止/技能/额度，生产Worker namespace目录操作、跨UID全链及真实Linux删除/恢复；图像矩阵R02，完整网盘R03。不能以临时HOME元数据测试替代真实回合，也不能把配置审查当隔离通过。
- 下一条具体动作：先核对当前Git/发布JSON；用户运行本机tool/localtest-via-ssh-tunnel/start-tunnel.ps1后，用现有TOTP进入后台/客户自己的Web账号进入前台，先新建目录并回收，再执行一条真实Codex回合。客户尚未登录时在其Linux终端用项目提供的CLI正常登录，不能用Deploy或UID1000认证代替。随后验证模型/强度、图片/增量/停止、技能和额度，逐项回填工单/验收。
- 停止/完成条件：需要本人登录或真实删除确认时保留等待，不绕过；R01主要链路及所需安全证据完整才可改DONE。用户告知额度低于9%时按既定要求收尾，当前不编造可用额度。
- 记录：[当日日志](../dev-log/dev-20261205.md)、[QA](../../prompt/QA-log/QA-20261205.clog)、[本次人工反馈](../acceptance/20261205-R01-manual-十项操作反馈与新增需求.md)、[自动验收](../acceptance/20261205-R01-auto-十项修复与服务器CLI复核.md)。


### 2026-12-05T20:57:49+08:00 本次反馈与交接

本次为文案整理／非开发轮次。现场工作分支 dev/2612-s2，HEAD c5b442949a27cb3da6bb13c000d1ab3f4aa06e62，已有用户提示词改动。R01 进度仍为 PARTIAL。[本次人工反馈](../acceptance/20261205-R01-manual-业务审计与会话启动反馈.md) 记录了新建会话与发送消息均被 Worker 隔离检查阻断，以及审计和 Linux 用户展示范围的新要求。以此为最新反馈，前文的线上指纹为上次验证快照。[工单0003](../tickets/202612/[处理中]0003-R01主体交互与客户管理复验.md) 保留未完成项。

接续第一步：收到实施指令后，核对目标部署版本和报错客户的实际 Worker 隔离检查结果，再按新稿处理业务审计与列表。此次只做源码核对，没有远程会话或测试进程需要接续。


### 2026-12-05T21:50:29+08:00 本次 R01 续作检查点

dev/2612-s2，起始 HEAD b771c2f369f58fdda5c417a093c0394497791b98，起始干净。按用户四项执行。业务审计、受管环境筛选、文件及目录提示词和空白会话首发适配已有源码及回归。第 5 条多 Web 登录与第 6 条同 UID 多实例仅保存需求，暂不进入开发。用户自己的 prompt/prompt-261201.md 编辑保留。

已发布源码版本 9d9a1d4d992946fcadd0b9f035723a87，HTTP 健康。真实 Worker 1004 日志隔离未通过，用户在实际挂载命名空间读取 /home 为 root:root/1777，客户 HOME 为 UID/GID1004/0700。新模板明确配置只读 /home、/root、/run/user tmpfs 及模式，由根辅助程序统一生成。新辅助文件已上传、校验 SHA fea75a81528feae9367d83e3cdf7c38f4450a0c23e977bd7838f22b4b7be68f4，Bash 语法和 systemd-analyze verify 通过。

当前等待用户一次性以 root 完成临时 Worker 权限验证及原子替换辅助程序。下一步核对执行回执，再使用现有 Deploy 发布脚本自动 prepare、更新已登记 Worker 并复核运行态。旧服务未因新模板提前重启。R01 当前 PARTIAL，未跨轮，真实模型回复仍待复验。


### 2026-12-05T21:57:35+08:00 当前 R01 交接

本次四项修正已发布。临时权限确认为 /home 0755 且 Worker 不可写，客户 HOME 0700、可写；发布自动刷新四个登记 Worker，UID1004 已启动并日志确认隔离通过。Gateway PID73208，3210/3211 HTTP200，五个产物与本地一致。进度仍为 R01 PARTIAL，0/3、0/80。主线尚缺已登录客户首条真实模型回复和其他完整验收，不启动 R02。

第 5 条[多 Web 客户切换](../../prompt/routemap/change-requests/20261205-前台多客户账号并行登录与切换.md)与第 6 条[同 UID 多实例](../../prompt/routemap/change-requests/20261205-同一Linux用户运行多个Codex实例考察.md)已保存，暂缓实施。用户提示词文件已有本人编辑，保持原样。无 Agent 预览隧道，发布 SSH 已退出。

下一条动作：用已登录且已有合法 Codex 会话授权的客户身份，在前台新建会话并发送首条消息，核对模型回复及已有会话续传，然后回填 [验收记录](../acceptance/20261205-R01-auto-四项修正与Worker隔离复验.md)、[工单](../tickets/202612/[处理中]0003-R01主体交互与客户管理复验.md)。部署初始化、后台创建 Linux 客户的模板说明见 [安装入口](../../tool/create-deploy-user/README.md)。


### 2026-12-06T03:45:57+08:00 八项需求文案整理

本次仅核对代码与整理文案，全程为非开发轮次；分支 dev/2612-s2，HEAD b771c2f，已有源码及用户截图、讨论记录的工作区差异均保留。R01 当前仍为 PARTIAL，原有 0/3 与主项 0/80 延续。

[需求草案](../../prompt/routemap/change-requests/20261206-Codex终端与多环境八项需求整理草案.md)记录八项改稿，包含用户明确提出的一 Web 客户绑定多 UID 决定，以及待考察的设备码登录和 Go/Unison 方案。旧多 Web 登录与同 UID 多 Codex 实例设想保留为历史。此次没有启动改动或调整已生效的验收定义。[用户界面与 CLI 反馈](../acceptance/20261206-R01-manual-面包屑与客户CLI反馈.md)仅依据所提供的截图和错误原文整理。

下一次接续 R01 开发时，仍从上一条现场客户会话复验入口开始；新需求等待用户发回确认后的执行范围。本次无远程连接、隧道、运行中命令或待清理资源。记录见[当日 QA](../../prompt/QA-log/QA-20261206.clog)及[开发日志](../dev-log/dev-20261206.md)。
