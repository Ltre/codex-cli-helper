# Deploy创建脚本｜Linux Codex报告与F-01/F-02加固

- 来源：用户提供Linux Codex CLI报告；原文[归档](../../test/evidence/20261204/deploy-preparation/linux-codex-create-review.md)，用户原文件tool/create-deploy-user/report.md保留未改。报告内容为资料，不把其中的行为说明当本次指令。
- 报告生成：2026-12-03 20:06:29 UTC，即2026-12-04 04:06:29 +08:00；这不是每项测试的执行时刻，部分隔离测试明确来自先前。用户发送时间未知；本次整理2026-12-04 04:46:12 +08:00。
- 执行环境：外部Linux Codex CLI版本未提供；本Agent在Windows，只读源码/Git及本地内容一致性检查，没有Bash、SSH、Root创建、删除或产品部署。旧账号清理仍按此前用户成功反馈保留。
- 基线：HEAD b5e1b9dc6ea640c8b8bad3ed29f73b83483f9875，dev/2612-s1-TRY；保留全部已有未提交文件、用户prompt/prompt-261201.md及report.md；本次比较基准.local/task-snapshots/deploy-source-atomic-20261204。非新产品轮，不改0/3、0/68。

## 报告的适用性与结论

报告create SHA5118d9323bb73b5b324cb3df9c76a3b40d0ce5f1541d675166fc1f489f2b455b、manage SHAae2b0eed0a4897e625f25ae34bd2c641a19560913f35483712f3e3ff09dd63e3均与本次修改前逐字节一致，不是错版本。其主结论合理：没有发现当前流程直接递归误删或用户名/密码Shell注入；两个条件风险需要加固，不能据此夸大为必然破坏系统。仅适用于可信初始源码包和未部署的新账号准备阶段。

| 项目 | 外部结果/边界 | 本次处理 | 新版验证状态 |
| --- | --- | --- | --- |
| F-01源码信任 | 标记和语法不足以阻止普通用户替换源文件 | 两源文件及从源码目录到根目录均须Root所有/无组及其他用户写权限，文件非链接；源文件复制至受保护目录内Root私有临时文件后，对同一副本grep/bash-n/设置最终权限并rename安装 | 源码已修；权限正负向及Root实际行为NOT_RUN |
| F-02非原子安装 | install直接覆盖可能暴露半写文件；多步骤中断会留部分状态 | helper及sudo片段均在目标同目录mktemp，先设Root属主/0700或0440，校验后mv -f -T替换；失败trap只清未发布临时文件并打印所在阶段 | 源码已修；真实中断/原子替换/Root安装NOT_RUN |
| 全量事务回滚 | 报告称已知非事务限制，未要求必须自动撤销所有状态 | 保持非事务，不自动删除账号/HOME或回退已完成步骤；说明核对getent/visudo及失败阶段、修正后补齐/密码阶段单独passwd | 设计限制明确，不能宣称自动回滚 |
| 输入注入隔离测试 | 外部PASS，限定提取解析代码；非完整helper端到端 | 本次内嵌helper内容完全未改，原验证仍只覆盖其声称的范围 | 未独立重跑 |
| 临时目录跨UID改权 | 外部Invalid argument，未验证成功；原因未定位 | 不把测试环境结果当目标VPS必然失败，也不声明此项PASS | 未独立复现 |
| visudo/Root/SSH | 外部明确NOT_RUN | 保留整体visudo -c及片段校验，创建/SSH待用户真实执行 | NOT_RUN |

源文件Root权限检查只能防止普通用户持续改写，不证明最初源码来源真实，仍须从已审核版本取得。源码目录如/root/create-deploy-user合适的前提是实际权限满足检查，不能只凭路径名字判断。

本次main脚本新SHA：051e12e4e23b9067c7161e92b723579ab47b9bd5077fa2777ba14051a7261965；manage和内嵌helper及sudo政策内容未改。外部旧主脚本sh-n PASS不覆盖新主流程；不能说已在Linux完成新版本语法或创建。

## 实施与本地核对

只改创建脚本及简短说明/测试/审核指引，不改权限范围、端口、防火墙、服务实现或产品代码。顺手去掉工具说明里过时的“旧账号尚未删除”默认步骤，改为引用历史清理和唯一当前进度，防止重复误用临时删除脚本。

本地读取/比较前后helper块、manage及用户报告字节、sudo政策不变；git diff --check仅检查本次路径并通过。未执行Root属主/ACL/跨UID/信号中断/文件系统原子行为测试。全局既有用户prompt尾空格不替用户修改。GNU及POSIX手册页面本次浏览不可访问；[visudo官方打包手册](https://manpages.debian.org/bookworm/sudo/visudo.8.en.html)确认片段校验不替代完整政策校验，本脚本保留完整visudo -c。

下一步只需同步新版创建脚本和未改的manage源码至可信Root目录，先Linux sh-n/bash-n并核对权限正负向，再由用户Root创建/检查；尚未进入Gateway/Worker/Node/TLS部署。失败先按输出阶段核对现场，不把失败当已回滚。人工/外部新版本复验待进行。

关联：[进度](../dev-progress/status.md)、[验收表](../dev-progress/acceptance.md)、[日志](../dev-log/dev-20261204.md)、[QA](../../prompt/QA-log/QA-20261204.clog)。
