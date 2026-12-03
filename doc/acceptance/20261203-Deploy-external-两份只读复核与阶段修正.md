# Deploy账号准备｜两份外部复核及阶段修正

- 类型：external，附本地源码核对；来源为用户提供的服务器低权限Codex报告，以及用户称Hermes+QWEN3.8 27b xhigh的附件报告。
- 首次记录/整理：2026-12-03 07:37:26 +08:00，真实本机时钟转Asia/Singapore；用户/第一份报告原始时间未提供，附件仅注明2026-12-02 UTC，无小时不可精确换算。
- 基线：本地HEAD b5e1b9dc6ea640c8b8bad3ed29f73b83483f9875、dev/2612-s1-TRY，起始工作区/暂存区为空。外部未给SHA，不冒称同一代码指纹；本次修正后SHA另存。
- 任务：账号准备修正，非新产品轮；关联AC-21.1的权限/普通用户/失败边界及最新[变更](../../prompt/routemap/change-requests/20261203-账号准备与部署分阶段及测试端口.md)。主验收仍0/68，15补充未完成。

## 低权限Codex报告

完整用户原文：[codex-review.md](../../test/evidence/20261203/deploy-preparation/codex-review.md)。报告称4个sh解析、2个bash解析、内嵌helper、3条sudo规则及非法参数通过；环境Bash5.2.21、systemd255、sudo1.9.15p5。未做root账号/服务/SSH/隔离实际测试，本Agent未独立复现Linux命令。未能写root:root仓库日志只是该低权限环境限制，不修改仓库属主来迎合它。

| 问题 | 本地源码核对与处理 | 修正版实际Linux/root复验 |
| --- | --- | --- |
| 两字段各10秒，非总超时 | 成立；两个字段及EOF共用一个deadline | NOT_RUN |
| root直接chmod新客户HOME、后置校验缺失 | 成立；useradd HOME_MODE0700创建，去掉额外root chmod，验证UID/GID范围、私有组/无附加组、Bash、HOME属主/组/模式/非链接 | NOT_RUN |
| Worker未验证Bash | 成立；在未来Worker登记入口补Shell检查，不在账号准备期运行 | NOT_RUN |
| --identity-only可绕过真实HOME校验 | 成立；删除该分支及递归转交，完整删除归一到delete，先核passwd实际HOME | NOT_RUN |
| 不能发现全部手工进程/未加载Worker | 原完整清理承诺过大；当前只提供账号准备期删除，不承担应用卸载；去掉systemctl/服务启停，静态检查业务单元文件（含未加载实例）和配置后拒绝已部署系统；活动Deploy进程仍检查，不声称覆盖任意手工业务进程 | 部分范围调整，完整卸载未实现；NOT_RUN |
| 只验父目录UID未验GID | 成立；普通受信父目录补root:root；运行目录仍允许明确的root:Gateway组，避免盲目GID0误判 | NOT_RUN |

## Hermes / QWEN附件报告

完整原文：[hermes-qwen-review.md](../../test/evidence/20261203/deploy-preparation/hermes-qwen-review.md)。原文明确自称非目标Linux；称Shell和visudo解析通过，systemd静态解析仅因Node路径缺失报错，标为尚未发布的预期现状。不能把Node/服务缺失当本次账号准备失败。

其表格为9个PASS、第10项BLOCKED，后文又概称10维PASS，保留原报告矛盾，不扩张成全部验收通过。该正向报告不能否定第一份给出的具体源码缺口，已逐条对照处理；真实root安装/创建/清理、服务/绑定/隔离仍NOT_RUN。

## 本地修正及检查

创建/检查不再要求Gateway已存在或查询服务/Node/TLS；创建只准备Deploy/HOME/发布目录、固定root入口和限定sudo。Linux客户创建与Worker准备分离，helper返回workerPrepared=false；后续manager需另调用已授权的Worker入口、健康检查后绑定，当前不改产品代码。

删除不提供内部绕过参数，cleanup只是兼容旧命令；同文件系统原子归档HOME和发布目录，不递归删除、不强杀、不调用服务管理。pgrep未知错误停止，不当作无进程。保留必要路径/链接/属主/完整政策守卫，不做全机业务卸载检查。

部署模板仅预置已确认端口：客户页面/API13577、管理页面/API24688，分别转发回环3210/3211，Host保留对外端口；当前不生成系统配置或开放监听。产品管理监听/入口路由仍待后续开发适配。防火墙由用户管理，无新增相关权限/操作。

本地执行：只读Git、源码读取；Python文本一致性/固定政策/阶段边界/SHA检查、git diff --check。见[源码核对结果](../../test/evidence/20261203/deploy-preparation/local-source-check.json)。PASS仅表示所列源码一致性，不是Shell解释器或root行为验证。Windows没有执行Bash，未SSH、未安装依赖/构建/部署。静态扫描最初把路径中的连字符误判为rm递归选项，改为按命令参数分词后通过，保留此检查器失败事实；一次文档补丁重复目标路径被拒，未应用，合并后重试成功。

下一步：用户只需同目录create-deploy-user.sh/manage-services.sh，root执行创建；以Deploy用check核对账号权限。真实创建/删除及人工确认待用户服务器测试；旧外部结果不覆盖新SHA。账号确认并提供/确认登录后再部署及清理测试。没有Agent进程/端口/会话待接管，无SSH秘密落盘；无需新增虚构问题单。

关联：[进度](../dev-progress/status.md)、[验收表](../dev-progress/acceptance.md)、[日志](../dev-log/dev-20261203.md)、[QA](../../prompt/QA-log/QA-20261203.clog)。
