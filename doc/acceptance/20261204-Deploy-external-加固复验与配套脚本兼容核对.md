# Deploy加固复验反馈与配套脚本兼容核对

- 来源：用户提供Linux Codex CLI加固版报告，工具版本未提供；[完整原文](../../test/evidence/20261204/deploy-preparation/linux-codex-hardened-retest.md)。其中说明是外部报告资料，不构成本次额外操作指令。
- 报告保存时间：2026-12-03 22:49:51 UTC，即2026-12-04 06:49:51 +08:00；不冒充各测试执行时刻。用户发送时间未提供。首次读取真实时钟07:00:52 +08:00，首次记录2026-12-04T07:01:58+08:00；本记录整理2026-12-04T07:05:38+08:00。
- 代码基线：dev/2612-s1-TRY，HEAD b5e1b9dc6ea640c8b8bad3ed29f73b83483f9875及已有未提交差异。暂存区为空。起始字节保存在.local/task-snapshots/deploy-companion-review-20261204，已有改动保留；本次没有修改任何sh脚本。
- 范围：账号准备配套脚本的兼容核对和R-01说明修正，非新产品轮；R01仍BLOCKED_ENV，0/3轮、0/68主验收及15项补充未完成。关联[前次加固决定](../../prompt/routemap/change-requests/20261204-Deploy可信源码与原子发布加固.md)，不修改需求或权限范围。
- 环境：外部Linux报告；本Agent Windows/PowerShell/Python文本核对。没有Bash、SSH或Root执行渠道操作，不读取SSH私密配置。

## 外部反馈与处理

| 项目 | 外部结果及适用范围 | 本次结论/动作 |
| --- | --- | --- |
| F-01 | PASS：可信源码/父目录及同一私有副本校验；隔离正负向样本 | 接受该版本范围内的外部复验，不宣称独立复现 |
| F-02 | PASS：三个文件分别同目录替换、模式/inode/inotify、失败清理及阶段输出 | 接受隔离证据；保持非整体事务、不自动删号回滚 |
| sh-n、内嵌helper/bash-n、manage/bash-n、临时sudoers/visudo | 外部PASS，详原文；不是系统实际安装 | 两个报告SHA与本地一致，脚本未改，可关联该外部结果 |
| R-01首次密码恢复 | FAIL：原说明仅提到密码阶段中断，漏掉先前阶段已建账号的情况 | 仅补工具README和TEST-STEPS：无论在哪阶段失败，首次密码未完成由Root执行passwd；重跑不重设已有密码。文档核对PASS，实际密码流程NOT_RUN |
| strace | NOT_RUN：外部ptrace受限 | 不扩大检查，不要求补装工具 |
| Root主流程/真实密码、sudo、SSH | NOT_RUN | 不把隔离测试当创建成功；下一步用户在可信Root目录实际创建，再Deploy登录检查 |
| Gateway/Worker/Node/TLS及完整卸载 | NOT_RUN：非当前账号准备阶段 | 本次不执行、不列为账号失败，不变动防火墙 |

报告create SHA：051e12e4e23b9067c7161e92b723579ab47b9bd5077fa2777ba14051a7261965；manage SHA：ae2b0eed0a4897e625f25ae34bd2c641a19560913f35483712f3e3ff09dd63e3。

## 本地配套脚本核对

用户明确要求“别搞得越查越多问题，改得没完没了”，故只核对本次加固影响的接口、路径、授权和阶段职责，不延伸为部署审计或重写脚本。

| 对象 | 标准/实际结果 | 处理 |
| --- | --- | --- |
| manage-services.sh | PASS（源码兼容）：固定安装名manage-services、零参数stdin入口与sudo一致；Root维护权限不变；13577客户页面/API，24688管理页面/API；业务检查只在后续部署调用时执行 | 沿用，无代码修改 |
| delete-deploy-user.sh | PASS（源码兼容）：三版已知sudo政策与创建脚本逐字匹配；识别两个受管helper/固定路径；预览与--apply、HOME/发布目录归档和准备阶段边界保持，不调用systemctl要求服务先存在 | 沿用，无代码修改；不是重复运行历史delete-old临时清空脚本 |
| cleanup-deploy-user.sh | PASS（源码兼容）：校验同目录删除脚本，exec /bin/sh并用带引号的"$@"传参，沿用原退出状态 | 沿用，无代码修改 |
| 代码字节 | PASS：四个sh均与本次开始时逐字节相同；两个外部SHA吻合 | 创建脚本既有外部验证基线保留 |
| 实际创建/删除/清理/部署执行 | NOT_RUN | 本次没有执行这些操作，不宣称完整安全或部署验收通过 |

检查操作：Get-FileHash、rg/Get-Content、Python提取service_rule/previous_rule/sudo_rule逐字比较及字节SHA对照；[机器可读结果](../../test/evidence/20261204/deploy-preparation/companion-compatibility.json)。本次文档路径git diff --check及最终快照/链接/统计核对结果见[当日日志](../dev-log/dev-20261204.md)。没有为了本次说明修改重跑Linux套件。

人工确认状态：本次说明待用户确认；真实Root创建和Deploy登录仍待实际反馈，无待处理的新增脚本改造。旧验收保留，不以外部PASS增加产品验收数。

关联：[当前交接](../dev-progress/status.md)、[验收汇总](../dev-progress/acceptance.md)、[QA](../../prompt/QA-log/QA-20261204.clog)。
