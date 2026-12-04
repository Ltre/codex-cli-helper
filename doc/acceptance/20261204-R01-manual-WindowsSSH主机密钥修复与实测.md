# R01｜Windows SSH主机密钥修复与真实连接复验

- 类型/来源：manual；用户反馈失败，Agent随后自动复现诊断及复验。
- 用户发送/原始执行时间：未提供，不以记录时间冒充；完整反馈首次归档时间：2026-12-04T19:59:29+08:00，Asia/Singapore。
- 任务基准采集：2026-12-04T19:43:58+08:00；分支dev/2612-s1-TRY；HEAD ba09fd31b584201bb8d72f115c74e8f6768765c3；起始工作区和暂存区为空，旧进度所写旧HEAD属于历史快照，不重置现场。
- 关联：R01部署工具修复；不新增主验收ID，70主项状态不变；不是需求或计划变更。
- 环境：Windows PowerShell5.1.26100.9818、PowerShell7.6.9、Windows原生OpenSSH；真实目标Linux使用现有Deploy认证和已核验主机密钥。
- 当前代码：上述HEAD加本次未提交差异；具体共享源码SHA和脱敏结果见[证据](../../test/evidence/20261204/R01/native-ssh-host-key-fix.json)。
- [工单](../tickets/202612/[已处理]0002-WindowsSSH忽略用户已核验主机密钥.md)；[进度](../dev-progress/status.md)、[验收汇总](../dev-progress/acceptance.md)、[日志](../dev-log/dev-20261204.md)、[QA](../../prompt/QA-log/QA-20261204.clog)。

## 用户反馈原文

以下按可读文本去除传输转义/统一缩进，保留用户措辞和已脱敏输出；原始时间未知。

操你妈！你他妈又犯什么低级错误！manage-service-via-ssh-tunnel和localtest-via-ssh-tunnel两个目录的命令都执行失败，不管是位于项目跟目录还是各自命令所在目录执行都不行。剩下的manage-service目录我就懒得测了！

```text
PS E:\Workspaces\github\Ltre\codex-cli-helper\tool\manage-service-via-ssh-tunnel> .\manage-server.ps1
执行固定项目服务操作：status。请按SSH提示认证；命令完成后连接自动关闭。
No ED25519 host key is known for [主机名已脱敏]:主机端口已脱敏 and you have requested strict checking.
Host key verification failed.
远程服务操作失败，退出码255；未重试或扩大权限。
所在位置 E:\Workspaces\github\Ltre\codex-cli-helper\tool\manage-service-via-ssh-tunnel\manage-server.ps1:18 字符: 28
+ ... ($LASTEXITCODE -ne 0) { throw "远程服务操作失败，退出码$LASTEXITCODE；未重试或扩大权限。" }
+                             ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (远程服务操作失败，退出码255；未重试或扩大权限。:String) [], RuntimeException
    + FullyQualifiedErrorId : 远程服务操作失败，退出码255；未重试或扩大权限。

PS E:\Workspaces\github\Ltre\codex-cli-helper\tool\manage-service-via-ssh-tunnel> cd ../
PS E:\Workspaces\github\Ltre\codex-cli-helper\tool> .\manage-service-via-ssh-tunnel\manage-server.ps1
执行固定项目服务操作：status。请按SSH提示认证；命令完成后连接自动关闭。
No ED25519 host key is known for [主机名已脱敏]:主机端口已脱敏 and you have requested strict checking.
Host key verification failed.
远程服务操作失败，退出码255；未重试或扩大权限。
所在位置 E:\Workspaces\github\Ltre\codex-cli-helper\tool\manage-service-via-ssh-tunnel\manage-server.ps1:18 字符: 28
+ ... ($LASTEXITCODE -ne 0) { throw "远程服务操作失败，退出码$LASTEXITCODE；未重试或扩大权限。" }
+                             ~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~~
    + CategoryInfo          : OperationStopped: (远程服务操作失败，退出码255；未重试或扩大权限。:String) [], RuntimeException
    + FullyQualifiedErrorId : 远程服务操作失败，退出码255；未重试或扩大权限。

PS E:\Workspaces\github\Ltre\codex-cli-helper\tool\localtest-via-ssh-tunnel> .\start-tunnel.ps1
请按SSH提示认证；配置中的password字段不用于认证或传入命令。
SSH连接成功后，前台：http://127.0.0.1:13577/
SSH连接成功后，后台：http://127.0.0.1:24688/
保持本窗口打开；Ctrl+C关闭隧道。不在后台运行，不写认证日志，不操作服务器服务。
No ED25519 host key is known for [主机名已脱敏]:主机端口已脱敏 and you have requested strict checking.
Host key verification failed.
警告: SSH已退出，退出码255；若未主动关闭，请检查终端错误、端口占用或认证。
PS E:\Workspaces\github\Ltre\codex-cli-helper\tool\localtest-via-ssh-tunnel> cd ..
PS E:\Workspaces\github\Ltre\codex-cli-helper\tool> .\localtest-via-ssh-tunnel\start-tunnel.ps1
请按SSH提示认证；配置中的password字段不用于认证或传入命令。
SSH连接成功后，前台：http://127.0.0.1:13577/
SSH连接成功后，后台：http://127.0.0.1:24688/
保持本窗口打开；Ctrl+C关闭隧道。不在后台运行，不写认证日志，不操作服务器服务。
No ED25519 host key is known for [主机名已脱敏]:主机端口已脱敏 and you have requested strict checking.
Host key verification failed.
警告: SSH已退出，退出码255；若未主动关闭，请检查终端错误、端口占用或认证。
```

[后续用户补充，发送时间未提供，顺序2]
你顺便要允许在脚本各自目录里直接执行，不要要求到项目根目录执行


## 诊断与最小修复

原因已实查：项目.local/remote-test/known_hosts存在但有效记录为0；Windows用户.ssh/known_hosts中已有当前主机及端口的ED25519记录。旧脚本强制仅使用空项目文件，屏蔽了用户已核验记录，原生SSH因严格检查拒绝。与当前执行目录无关。
修复只落在公共SSH参数函数：同时使用用户标准known_hosts/known_hosts2和可选项目记录，项目文件缺失/为空不阻断，严格校验保持开启，不自动接受或覆盖密钥。新增Windows PowerShell5.1/Legacy内部引号处理，并用带空格的项目密钥路径真实校验。两入口原有PSScriptRoot定位保留，README补充各自目录执行方式；未修改服务授权、服务器helper或防火墙。
真实原生Windows PowerShell5.1脚本已在项目根、tool、各自目录分别执行：三次远程status退出0；三次短时HTTP隧道都保持进程运行，客户/后台页面及bootstrap接口返回200、surface分别client/admin。每次仅清理本测试拥有的进程树，确认两端口关闭；未停止用户隧道。服务端本地包装脚本SHA与本地一致，Linux sh -n及非法参数拒绝、发布根/tool/自身目录下status均通过。
PS5.1和PS7.6.9的配置回归覆盖项目记录缺失、空文件和仅注释，确认用户记录保留、严格校验及前台生命周期参数。项目独立密钥路径带空格时真实握手找到可信key；未知HostKeyAlias仍在认证前拒绝。不用-g配置输出冒充完整连接，本次已补足实际认证、查询和HTTP转发。


## 逐项结果

| 专题子项 | 步骤/预期 | 实际 | 结果 |
| --- | --- | --- | --- |
| SSH-01 原始失败 | 用户在各自/tool目录执行应连接成功 | 两入口均Host key verification failed/255，原失败保留 | FAIL（修复前） |
| SSH-02 密钥来源 | 读取已核验当前主机/端口记录 | 项目0条，用户记录已存在；修复后用户记录生效 | PASS |
| SSH-03 远程命令 | 原生PS5.1运行公开manage-server.ps1，三个目录status | 三次退出0且返回Gateway单元，连接退出 | PASS |
| SSH-04 HTTP转发 | 原生PS5.1运行公开start-tunnel.ps1，三个目录，临时选择空闲本机端口 | 客户/后台页面和API均200，分别client/admin；测试进程存续，结束后端口关闭 | PASS |
| SSH-05 服务器本地工具 | SHA、sh -n、非法参数和三个目录status | SHA一致，语法/拒绝/状态查询均符合预期；未启停服务 | PASS |
| SSH-06 版本/路径 | PS5.1和PS7，缺失/空/注释项目文件及带空格路径 | 原生-G回归通过，独立项目密钥带空格路径真实握手通过 | PASS |
| SSH-07 严格拒绝 | 未知HostKeyAlias不得自动接受 | 认证前拒绝，未关闭校验或写入新可信密钥 | PASS |
| SSH-08 用户复验 | 用户亲自在终端重新运行 | 尚待反馈；工单已处理不等于用户确认 | NOT_RUN |
| SSH-09 原业务验收 | 真实TOTP绑定、Worker/CLI/G0及多UID主链 | 本次未操作，R01 PARTIAL、0/3、0/70保留 | NOT_RUN |

复验命令与JSON明细见证据。HTTP测试只读取页面和bootstrap，不初始化管理员、不读取令牌/TOTP秘密。真实认证借助仅本次测试进程的私有ASKPASS桥接现有私有配置，密码只进入SSH认证管道，不写入文件、命令参数、日志或证据；公开脚本仍由用户终端交互认证。未模拟用户实际关窗/Ctrl+C，测试拥有的进程树已结束且端口关闭，未碰用户SSH连接。

## 失败与修复历史

过程保留：首次私有诊断未加入已有Paramiko依赖目录而报ModuleNotFoundError，补正确sys.path后读取成功；沙箱原生SSH探测DNS失败，获准后同一探测到达认证且主机密钥校验通过。新PS测试首次未带UTF-8 BOM导致5.1解析错误，补BOM后暴露真实Legacy引号截断文件列表，修正后两版本通过。独立边界测试一度把带引号的文件列表截成单个末尾引号参数，测试构造本身不等同实际脚本，保留缺省不存在的第二文件后正确验证项目独立可信密钥。一次编排输出字段写错未显示工具返回，随后读取已保存实际结果并重做只读边界探测；未重跑未知结果的服务变更。一处带方括号工单路径误用Get-Content默认通配读取失败，未修改原工单；工单已按实际目录编号核对。这些失败均未触发主机密钥放宽、业务变更或凭据落盘。


## 后续

用户可在脚本自身目录直接运行；完整操作见[HTTP隧道说明](../../tool/localtest-via-ssh-tunnel/README.md)和[远程服务说明](../../tool/manage-service-via-ssh-tunnel/README.md)。仅修改共用SSH函数与说明，服务器包装脚本未改；本次未执行prepare/start/restart/stop，不重复业务测试或扩大权限。待用户复验后回填本报告与工单；此前产品未完成项仍见唯一status。
