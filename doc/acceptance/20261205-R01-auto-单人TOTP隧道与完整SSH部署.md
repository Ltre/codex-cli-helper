# R01｜单人TOTP、隧道就绪与完整SSH部署

- 类型/执行者：auto；本地Agent、Node22/Windows PowerShell5.1、原生OpenSSH/SCP、Linux Node22与CUA模拟页。
- 任务开始2026-12-05T05:57:55+08:00；报告记录2026-12-05T06:46:34+08:00，Asia/Singapore；各工具仅给出运行用时而无用户执行时间，不补造逐项绝对时间。
- 代码：dev/2612-s1-TRY / 958e0cafc71206205fe57751df3bc729d071e320加本次未提交差异，起始干净、暂存为空；源文件清单和统计见当日日志，编译产物SHA见[发布核对](../../test/evidence/20261205/R01/deployed-release.json)。
- 关联：R01、AC-21.1-15～16与部署工具；[主决定](../../prompt/routemap/change-requests/20261205-单人TOTP后台与隧道就绪反馈.md)、[新增部署决定](../../prompt/routemap/change-requests/20261205-完整构建SSH发布与服务运维.md)、[原反馈](20261205-R01-manual-四项反馈与执行授权.md)。
- [进度](../dev-progress/status.md)、[验收台账](../dev-progress/acceptance.md)、[R01](../dev-progress/R01.md)、[日志](../dev-log/dev-20261205.md)、[QA](../../prompt/QA-log/QA-20261205.clog)。

## 结果与实施理由

按用户约定：【旧】【新】同发且无另注即执行，以新版为准，旧版辅助；先前文案阶段的禁改代码不延续到执行。该习惯已写入doc/workflow.md，根AGENTS/README/PROMPT-INIT保持不变。
后台单人仅TOTP：首次经Deploy SSH环回地址直接显示二维码，不注册管理员登录名/密码、不读初始化令牌；后续仅动态码。内部身份只用于现有会话关联，前台客户密码方式不变；旧绑定与客户数据保留，旧管理员密码不再作为入口。防重放、短时受限绑定会话、CSRF、来源校验和Cookie/路由隔离保留。为防本机其他Linux用户抢先配对，生产绑定额外比对内核TCP对端UID与本地Deploy身份，查不到即拒绝，不增加人工输入或sudo授权。
localtest保持原生SSH同步占用前台；同进程监测线程确认两个监听端口后显示地址，并单独报告两入口HTTP检查，退出时结束。已有端口不抢占、不停止用户SSH。服务管理仍是一次命令，结束提示明确不会关闭另行建立的HTTP隧道。
新增tool/deploy-vai-ssh完整发布：本机构建→白名单产物打包→Deploy/目录检查→SCP→SHA→私有运行时/生产依赖→发布→prepare/restart/status→双入口HTTP。复用固定root入口，不扩权、不碰防火墙、不上传.local或客户数据。切换非全局事务，旧版本留在本次stage/previous，失败不伪称回滚；现有私有Node22已用，首次缺失时下载分支仅代码/语法核对，未在清空runtime的新主机执行。
多实例核实采用openai-docs技能及官方认证/配置文档。独立home+file存储可分离认证；Windows0.171.0-alpha.13.2公开假key并行本地login及单侧logout验证通过。没有真实OAuth、令牌续期、项目并发写或Linux双账号证据，目标Deploy也没有可运行Codex；不安装/替换客户CLI、不读取真实auth.json，不提前上线后台多实例功能。同UID不提供彼此防读写权限，独立home不隔离共享项目、Git和项目配置；原文绝对互不干扰/删除目录完整清理说法已修正。


## 可重复命令

```text
npm run typecheck
.local/node22/node_modules/node-win-x64/bin/node.exe --import tsx --test test/core.test.ts
powershell.exe -NoProfile -ExecutionPolicy Bypass -File test/deploy/ssh-client-options.ps1
python test/deploy/codex-homes.py
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tool/deploy-vai-ssh/deploy.ps1
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tool/deploy-vai-ssh/deploy.ps1 -Action status
python .local/r01/test-totp-tunnel-live.py
python .local/r01/ssh.py runfile .local/r01/run-linux-smoke.py
python .local/r01/ssh.py runfile .local/r01/check-totp-release.py
```

公开脚本仍交互认证。实际Agent测试通过私有ASKPASS桥接现有受保护配置，密码只进入SSH认证管道，未写命令参数/源码/日志；私有助手没有打包进产物。CUA只访问公开样本夹具，未打开真实TOTP绑定页、未代扫用户二维码。

## 逐项验证

| 子项 | 实际步骤与预期 | 实际结果 | 状态/证据 |
| --- | --- | --- | --- |
| 类型/Node22 Windows | 前后端类型检查，12项本地回归 | 类型通过；10 PASS、2 Linux-only SKIP，SQLite实验提示保留 | PASS / 当日日志 |
| Linux回归 | 最终bundle在目标Node22执行 | 12 PASS、0 FAIL、0 SKIP | PASS / [完整输出](../../test/evidence/20261205/R01/linux-regression.json) |
| 旧绑定升级 | 隔离旧DB、旧密码、新TOTP、原客户 | key/客户保留，旧密码入口拒绝，OTP重放拒绝 | PASS / Linux及Windows测试 |
| 首次绑定身份 | Linux真实TCP反向UID及生产Gateway | 测试读取自身实际UID；目标SSH/本机请求确认Deploy UID1002可绑定，转发头拒绝；Gateway UID994 | PASS / [发布检查](../../test/evidence/20261205/R01/deployed-release.json) |
| 无令牌QR/OTP页面 | CUA公开样本首次/已绑定两种状态 | QR280加载；无账号/密码/令牌字段；已绑定页仅一个6位动态码输入 | PASS / [DOM结果](../../test/evidence/20261205/R01/browser-totp.json) |
| 原生隧道 | 根/tool/自身目录；认证后确认提示及HTML/API | 三处两入口200，Deploy配对权限通过，提示出现；所有测试端口关闭 | PASS / [原生实测](../../test/evidence/20261205/R01/native-tunnels.json) |
| 占用端口 | 持有端口再运行脚本 | 拒绝启动，原监听保留；无抢占或杀用户连接 | PASS / 同上 |
| 发布全链 | 公开脚本真实构建/上传/SHA/npm ci/prepare/restart/status/HTTP | 生产依赖196包；两次有效发布，最终版本SHA匹配；Gateway活动 | PASS / [最终部署](../../test/evidence/20261205/R01/deployment-full.json) |
| 发布运维入口 | 在部署脚本自身目录Action status | 一次SSH完成且正常退出；中文UTF-8提示正常 | PASS / [运维输出](../../test/evidence/20261205/R01/deployment-status.json) |
| Shell参数/语法 | sh -n发布脚本、bash -n新版准备源码；空/换行/操作符/多余参数 | 均符合预期；非法ID在修改前拒绝，未执行服务操作 | PASS / 发布检查 |
| Socket激活 | 普通Deploy的测试专用fd3 manager | 畸形客户请求400，没有sudo/系统单元改动，临时socket清理 | PASS / Linux输出 |
| Codex文件式存储 | Windows真实CLI、两个临时home/公开假key、并行本地login/单侧logout | auth文件分别落盘；A退出后B不变 | PASS / [样本](../../test/evidence/20261205/R01/codex-home-probe.json) |
| 新机Node首次下载 | 固定官方URL/SHA与语法检查 | 当前项目已有Node22，未清空后重装或在其他架构测试 | NOT_RUN |
| 用户真实绑定/双账号/主链 | 本人扫码；Linux两个真实OpenAI账号、刷新续期、CLI/G0/多UID | 未执行，不以样本/单元/Socket监听替代 | NOT_RUN；产品0/3、0/70保持 |

## 失败历史与边界

失败与修正按实际顺序保留：
1. 沙箱内Node夹具虽运行但浏览器/外部回环不能访问；首次CUA导航超时。改为获准的本地夹具进程后HTTP200、浏览器验证成功。错误页data URL被工具策略拦截而不能重新取得句柄，未绕过；错误页未标记保留，成功测试页均显式关闭。
2. 部署初验发现系统Node为24，脚本先停止，未触及服务器；改为优先使用项目已有私有Node22并恢复调用者PATH。
3. 同名npm.cmd在PATH可匹配两份，曾把第二个npm路径当参数；选择首个可执行入口，并显式以Node22执行npm CLI后构建通过。
4. Windows5.1无Profile环境下Get-FileHash不可用，发布前停止；改为.NET SHA256流式计算，不依赖该模块。
5. 初次捕获部署输出存在编码混用；三类脚本临时采用UTF-8并在退出恢复原编码，最终发布/运维提示正常。
6. 新增UID判定时TypeScript指出record&&表达式的string|number类型，修正为显式number判断后类型检查通过。
7. 一次批量apply_patch含同路径删除/新增被校验拒绝，未应用；拆成正常更新后继续。
8. 文档Python写回默认CRLF造成diff空白检查失败；恢复各文件原换行风格后通过，不改历史快照。
上述失败在已部署版本切换前或针对新增检查，未清理客户数据、绑定真实TOTP或放宽权限；每次失败范围及最终复验见证据。


最终服务器Gateway PID=481877、UID994活动；manager及两个Worker Socket活动，进程可能等请求激活，不宣称完整Worker健康通过。后台required=true（用户未绑定），Agent只读此布尔元数据，未生成真实配对密钥。两个有效发布的前版本分别留在`.deploy-84be6f8f5626490c9af6e6b308b4451f/previous`和`.deploy-6f0b590eabdc404eaed03e5e3fb95f17/previous`；未删这些备份或旧root令牌文件。

所有测试隧道已结束且端口关闭；夹具PID32308/37432/8380已确认不存在，真实Codex测试子进程结束且临时home清理，用户SSH未动。没有Git暂存/提交/推送/分支操作，没有防火墙变更。

人工状态：待本人扫码与复验。R01仍PARTIAL，未自动进入R02。已观测的局部通过不替代70项主验收或15项补充的完整确认。
