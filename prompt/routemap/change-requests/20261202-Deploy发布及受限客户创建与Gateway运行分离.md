# Deploy发布/后台管理与Gateway运行分离

- 状态：用户明确确认的新需求与工具修正；原始发言时间未提供，首次现场记录2026-12-02 14:58:55 +08:00，本条实际建立 2026-12-02 15:52:03 +08:00。
- 原任务：审核85bed059b6180c20548680a8b967dfeed50e3959至50a51baf385f7f551303a810a2fe9bbc0c63b226的代码/文档，并在dev/2612-s1-TRY修正；工作起点c45e247仅比目标多用户提示词补充，保留其改动。
- 来源：本次对话，完整原文按顺序见[QA](../../QA-log/QA-20261202.clog)。本次是规范/计划及部署工具准备，不自动恢复暂停的产品R01或授权VPS写入。

## 最终有效用户决定

1. 专用codex-web-deploy用于SSH发布到/opt/codex-web-monitor/；Gateway保持原版nologin创建脚本，由systemd以其UID运行客户业务入口。
2. 项目目录检查/创建由Deploy创建脚本承担；日常发布也先检查存在且Deploy可写，发布后通过systemd启动/重启，实际进程为Gateway。中间误写由Gateway建目录已被用户纠正，不作为有效要求。
3. 用户明确澄清“仅codex-web-deploy可写，Gateway只读/执行”。各Web客户是运行自己Codex的普通Linux用户，各有同UID Worker，不是Gateway。
4. 新增管理员Web创建普通Linux客户用户及绑定能力；允许管理后端沿用Deploy身份，不新增codex-web-admin Linux账号。Deploy不加入root组或获得任意sudo，创建能力由固定root辅助程序实现。
5. 用户选择辅助程序路径/opt/codex-web-provision/create-user（独立root目录），创建脚本自动安装，无需操作者另写程序。
6. 用户要求在部署文档列清账号/权限、进程/Worker、目录属主及哪些程序需要root。

## 定义与验收变化

旧“Gateway登录部署运行”记录被替代；主规范原“Web不创建Linux用户”禁令仅对未经授权/普通客户自助创建保留。管理Linux用户变更须经过管理员认证、受限管理后端与root固定入口；Codex安装/ChatGPT登录/CLI启动仍手工，不集中认证。普通客户、业务Gateway/Worker不得获取管理sudo。

在主规范21.1末尾追加5条主验收，保留既有AC ID，新增AC-21.1-10～14：
- AC-21.1-10：管理员能够通过受控后台创建受管的普通 Linux 用户。
- AC-21.1-11：受限辅助程序拒绝特权账号参数、已有账号修改及任意系统命令。
- AC-21.1-12：新建 Linux 环境的 Worker 就绪后能够与 Web 客户账号建立绑定。
- AC-21.1-13：普通 Web 客户不能调用 Linux 用户创建或管理员绑定接口。
- AC-21.1-14：账号或 Worker 准备失败时保留真实结果，不错误绑定、不记录认证秘密。

主验收因此从63变为68（21.1从9变为14），其余条目/15项正文补充不变；不是以计划或工具源码计算通过量。N=3、每轮120分钟、最多360分钟保持，新增特权管理链路进R01并在R03复验，占原预算，不增轮或删必要功能，未完成如实PARTIAL。

## 权限与实施选择

Deploy拥有项目目录0755，运行进程只读代码；root拥有独立辅助目录0755和辅助程序0700。限定sudo只覆盖固定Gateway start/stop/restart及辅助程序零参数入口，不授权任意useradd/Shell；密码经受限stdin管道，不落参数/日志，helper禁sudo输入记录和SETENV。

受管新用户名codex-user-前缀、输入上限/固定HOME及UID/GID下限是本次最小权限实现选择，不冒充用户原话；既有普通客户Linux账号仍可绑定，不被辅助程序修改。helper当前只准备Linux身份/初始密码；Web界面、Worker注册和绑定事务仍待产品实现，不记已完成。

## 文件及后续验证

同步[主规范](../../idea/master/系统完整需求与技术规范-v1.0.md)、[三轮计划](../Codex-CLI-Web-Monitor-三轮开发计划-v1.0.md)、[覆盖定义](../Codex-CLI-Web-Monitor-验收与需求覆盖-v1.0.md)、[部署说明](../../../doc/research/deployment-permissions.md)、Deploy工具/校验提示和必要记录；原Gateway创建脚本保持起始字节，根AGENTS/README及用户prompt记录不改。

本次未运行Bash/WSL测试、产品构建或SSH/VPS操作；Linux语法/visudo/真实创建/登录/服务/边界均待验证。实际进度只在[status](../../../doc/dev-progress/status.md)、[acceptance](../../../doc/dev-progress/acceptance.md)及[R01](../../../doc/dev-progress/R01.md)，详细过程见[日志](../../../doc/dev-log/dev-20261202.md)。
