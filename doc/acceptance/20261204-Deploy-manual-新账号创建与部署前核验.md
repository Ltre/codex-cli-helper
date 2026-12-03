# 新Deploy账号创建反馈与部署前核验

- 来源：用户本人执行最新版create-deploy-user.sh后的终端反馈；创建命令版本SHA未随反馈另给，不冒称独立核验root-only文件内容。Agent随后实际以新私有SSH配置登录并执行只读检查；工具为Python/Paramiko及项目check脚本。
- 时间：用户创建/发送时间未提供；首次记录2026-12-04T07:34:44+08:00，整理2026-12-04T07:38:17+08:00，Asia/Singapore。本次不把记录时间冒充创建时间。
- 基线：dev/2612-s1-TRY，HEAD 96aac8b32ed5f75e098621054d3a74429da6c0f9；用户已提交上次工作，起始只有prompt/prompt-261201.md修改，暂存为空，予以保留；本次起始原字节.local/task-snapshots/deploy-readiness-20261204-073444。
- 任务：R01部署前评估/环境核验，不是恢复产品编码或新轮次。主验收仍0/68，完成轮数0/3，15补充未完成；相关AC-21.1权限/部署及G0/G1尚不因账号成功而判PASS。
- 前置：新Deploy凭据仅从.local/remote-test/ssh-connection.json读取，严格已有主机密钥核验；不打印认证信息，不上传文件、不执行root helper、不创建客户或启停服务。

## 用户反馈原文

```text
请交互设置 Deploy 登录密码；密码不写入脚本或日志：
New password:
Retype new password: 
passwd: password updated successfully
Deploy账号、发布目录及限定sudo已准备；未检查/创建/启动业务服务。
uid=1002(codex-web-deploy) gid=1002(codex-web-deploy) groups=1002(codex-web-deploy)
已有账号密码保持不变；Gateway准备、Worker、Node、站点等在部署阶段处理。
```

用户同时说明SSH私有信息已更新，并询问当前进度、自动化部署测试条件及所需修补；随后确认可运行时提供SSH隧道HTTP前后台预览，详[预览决定](../../prompt/routemap/change-requests/20261204-SSH隧道HTTP双入口预览.md)。

## 本次实际只读检查

执行：python .local/r01/ssh.py runfile .local/r01/readiness-current.py。远端Python以内存stdin执行本地check-deploy-user.sh，不上传脚本；其sudo调用全为-l授权查询。另查固定项目目录/运行时/产物、Gateway passwd与附加组元数据、候选客户HOME模式及固定systemd单元LoadState。probe退出0，内嵌check退出2表示有SKIP，并非忽略退出状态。

| 检查 | 状态 | 实际结果/限制 |
| --- | --- | --- |
| 用户Root创建与密码设置 | PASS（manual） | 用户报告passwd更新成功、UID/GID1002、私有组；不是Agent执行Root主流程 |
| 新SSH认证 | PASS（auto） | 成功以Deploy UID1002登录，连接已关闭；未记录连接身份/密钥 |
| Deploy目录/身份/允许授权查询 | PASS（auto，26项） | HOME/目录/helper元数据及固定入口允许查询通过，项目目录可写；完整有效清单只有约定入口，无额外ALL/Shell/useradd授权 |
| sudo负向查询 | BLOCKED（auto，5项SKIP） | 非零结果未给check可识别的明确拒绝原因；不冒称5项安全PASS，也不据此断言需要补权或修改创建脚本 |
| Gateway可见元数据 | PASS（局部） | 已有UID994/GID987，nologin，无额外组；未创建/修改。密码锁定、可写范围和systemd沙箱尚未实测 |
| 候选客户元数据 | PASS（局部） | UID1000/1001的HOME0700；未读取其会话内容，不代表Worker/CLI已就绪 |
| 运行时/产物/服务 | NOT_RUN（部署） | 项目Node和entry.js不存在，无全局Node；Gateway与manager单元not-found；符合旧发布目录已清理、尚未新部署阶段，不是账号创建失败。Worker模板查询返回空，不凭空认定状态 |
| 完整主链/多UID/真实CLI/G0/浏览器/HTTPS | NOT_RUN | 旧7项Linux原型测试仅其当时隔离范围，不自动等于当前环境验收 |

结构化实际观察见[证据](../../test/evidence/20261204/R01/deploy-readiness.json)；这是工具结果整理，不伪称完整原始终端逐字输出。本次无产品测试命令、构建、安装、服务或隧道需要接管。

## 当前阶段与最小下一步

现有认证/账号绑定、文件基本操作/上传下载/回收、会话只读解析、三栏页面是已可构建原型；历史基础测试已有结果，第一轮主要真实链路尚未交付。适合开始分阶段自动化部署准备，现有版本仍需两处已知衔接：

1. apps/server/entry.ts仍只监听3210，GatewayConfig未接adminPort；需接通前后台双入口，限定各入口路由及账号角色，保持页面/API同源，再验证两个入口。
2. apps/server/manager.ts仍要求create-user直接返回workerPrepared=true，而新helper明确只创建身份并返回false；需在成功后调用固定worker UID入口、核健康，再让Gateway绑定，失败保留创建结果且不自动重复建号。

之后准备项目内Node22/构建/运行依赖，按需prepare既有Gateway与固定服务，再跑单UID回归、真实systemd/至少双UID权限及真实CLI/G0验证；对应链路通过后给出实际可访问的SSH隧道HTTP预览。只补当前阶段必要衔接，不重写账号准备工具、不扩展到R02/R03或防火墙。

人工确认：账号创建有本人反馈，自动只读结果不能推广为所有特权行为PASS；本次没有修产品代码或启动部署。预览要求已确认并落盘，尚无可提供的真实地址。

关联：[进度](../dev-progress/status.md)、[R01](../dev-progress/R01.md)、[当日日志](../dev-log/dev-20261204.md)、[QA](../../prompt/QA-log/QA-20261204.clog)。
