# Gateway账号创建反馈与登录部署用途纠正

- 类型：manual；来源：用户亲自执行服务器命令并提供终端输出/后续反馈；非本Agent实测，工具版本未提供。
- 原始执行/反馈时间未提供；首次本地时钟记录2026-12-02 13:55:12 +08:00；本记录 2026-12-02 14:07:18 +08:00，时间按UTC+08:00，按首次记录日归档。
- 代码基线：本地dev/2612-s1，起始HEAD 0449aaaddee0030ea8d2021c800064ef89c868ff；用户执行的是此前nologin创建脚本，远端SHA未提供；本地旧脚本SHA 0321d306a7d1a710501328fbd0b85c96dbaa9cfeffd6825ed37fb76094fc6a1f，新版SHA c262fb110d0570bb298fd52ae6310b1daec53ea44082f18572f8eae66bfce243。
- 关联：R01账号前置及[最新有效用途决定](../../prompt/routemap/change-requests/20261202-Gateway同一账号登录部署和运行.md)；主产品验收不因工具账号创建而增加PASS。
- 环境：管理员终端，精确OS/包版本未由此次原始输出提供，不补造。

## 逐项结果

| 子项 | 预期/步骤 | 实际与证据 | 状态与适用边界 |
| --- | --- | --- | --- |
| 旧账号创建 | sh create-gateway-user.sh后id | 输出UID994/GID987，组仅987 | PASS（用户提供的终端输出；非独立复现） |
| 旧账号交互登录 | 用户需要su/SSH登录并部署 | su提示This account is currently not available | FAIL（用户实际用途）；与旧nologin设置相符，不代表useradd没创建 |
| 会话退出 | 解释auto-logout输出 | 提示等待输入超时自动退出；具体策略未核对 | 仅能解释为会话超时提示，根因/配置NOT_RUN，不据此判账号创建失败 |
| 部署入口 | 能连接、发布并运行系统 | 旧账号禁止登录，当前没有产品/产物/部署入口 | BLOCKED；承认原安排缺部署通道，不把systemd未来设计当当前可用 |
| 新脚本删除/创建 | 用户执行新版本 | 本地源码已修正；没有远端执行结果 | NOT_RUN |
| 新账号密码/SSH/实际UID/GID | 交互配置后实测 | 尚未提供 | NOT_RUN |
| 产品运行与安全隔离 | 真实部署与验收 | 没有实现或执行 | NOT_RUN，产品0/63 |

## 原始反馈（明确脱敏）

[用户反馈原文；仅终端主机提示符及混入的服务器路径明确脱敏]
# sh create-gateway-user.sh
Gateway 专用系统账号已创建，未授予 sudo，未配置 SSH 登录。
uid=994(codex-web-gateway) gid=987(codex-web-gateway) groups=987(codex-web-gateway)
timed out waiting for input: auto-logout[混入的服务器路径/提示符已省略]
[管理员终端提示符已省略] su codex-web-gateway
This account is currently not available.

创建失败

[后续补充，按收到顺序；发送时间未提供]
1. 你以systemd启动，但是你没有地方去启动这个开发的系统
2. 那我他妈的给你这个账号，你他妈的都连接不了，你部署个屁测试
3. 操你妈的！把事搞复杂了！老子本来就是要给你一个号运行和部署系统的
4. 还他妈的以为你要创建的gateway账号就是能自行部署的！
5. 你他妈的连GATEWAY都login不了，部署个鸡巴！干脆让GATEWAY能login，用来部署和运行程序！
6. 你他妈的现在直接修改刚才的GATEWAY用户创建程序就行了
7. 然后告诉我怎么把我错误创建的GATEWAY删掉，同时给出删除GATEWAY的bash脚本

## 原因与处理答复

用户原意为一个Gateway账号同时承担登录、部署和运行。Agent错误地准备了nologin、无HOME的服务身份。UID输出证明旧账号确实已创建，su失败是旧设置的效果；承认工具不符合用户实际用途，不以“安全服务账号本来如此”搪塞部署缺口。

现按用户授权修改原创建程序，提供删除脚本及同步说明/校验提示词，不再另建部署账号。新建为普通低权限用户、有HOME和Bash、passwd交互设密码；删除仅固定账号及空同名组，保留数据，不强制删除运行中的账号。未实际执行，不把源码修正标作用户已验证通过。

技术语义已对照[nologin](https://manpages.debian.org/trixie/login/nologin.8.en.html)、[userdel](https://manpages.debian.org/trixie/passwd/userdel.8.en.html)、[groupdel](https://manpages.debian.org/trixie/passwd/groupdel.8.en.html)手册；这些文档不能代替服务器实测。

下一步：用户同步新版到服务器后执行删除及新建并反馈，密码只在服务器交互输入/受保护私有配置保存。本Agent继续暂停SSH和产品开发，等待明确恢复。不新建虚构复杂故障工单；本次原因/答复与待复验在本记录保存。

关联：[工具](../../tool/create-gateway-user/README.md)、[前次外部报告](20261202-Gateway-external-QWEN服务器只读校验.md)、[status](../dev-progress/status.md)、[验收汇总](../dev-progress/acceptance.md)、[R01](../dev-progress/R01.md)、[日志](../dev-log/dev-20261202.md)、[QA](../../prompt/QA-log/QA-20261202.clog)。
