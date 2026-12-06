# R01构建、部署与SSH预览

当前任务、运行资源和完成度只查[status检查点](dev-progress/status.md)。本说明保存使用方法，详细结果见[本次验收](acceptance/20261204-R01-auto-双入口TOTP部署与接续.md)。

## 构建与发布

使用Node22，本次Windows私有运行时和VPS项目运行时均为22.23.5。源码和发布目录分开，Linux现场开发按[接续说明与通用提示词](linux-development-handoff.md)。标准源码环境运行npm ci、npm run typecheck、npm test、npm run build，构建输出dist/server及dist/web；测试bundle在dist/test。生产依赖在发布目录按锁文件以npm ci --omit=dev安装，运行时在/opt/codex-web-monitor/runtime，不覆盖全局Node。

qrcode是前端构建依赖，浏览器本地生成二维码，不调用外部服务。当前保留Node SQLite实验性提示与前端大chunk警告，不把它们当性能验收通过。

完整本机一键发布见[构建与SSH部署脚本](../tool/deploy-via-ssh/README.md)：无参数完成构建、校验上传、生产依赖、发布、按实际需要准备服务定义，最后重启及HTTP检查；定义未变且准备条件齐全时不重写systemd。独立运维继续使用专门的服务管理脚本。

## 一次准备与受限部署

新主机由root从可信目录运行tool/create-deploy-user/create-deploy-user.sh；同步整个目录，不能只复制主脚本留下旧manage-services.sh。创建器会在改账号前拒绝旧配套文件，仍不要求Gateway、Worker、Node或业务服务存在。完整权限分工见[部署权限说明](research/deployment-permissions.md)。

Root完整sudo政策查询须读取明确“该账号无授权”的结论，不能按返回0一律判断目标账号有权限。check的指定命令查询则在完整清单成功后，把退出1且无输出识别为政策拒绝；无需扩权或重建账号。

确认固定发布目录存在、非链接且Deploy可写，Node和构建就绪后：

```sh
printf 'prepare\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'worker 1000\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'worker 1001\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'start\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'status\n' | sudo -n /opt/codex-web-provision/manage-services
```

1000/1001是本次已核对客户UID，换机先核实际账号/HOME/组，不照搬。Gateway符合保留，缺失/确定偏差才处理。Socket监听不等于Worker实际运行/CLI兼容已通过。客户开通分为Linux身份创建、Worker准备、Gateway健康检查及绑定；失败保留UID和阶段结果，不自动重建/删除。已创建但未就绪的环境用固定worker UID入口重做准备，再刷新后台选择健康Worker绑定，不能重复点创建。

更新root-only helper是管理员维护，Deploy不得自行替换；新机首装同步完整修正版即可，不为更新程序扩大sudo。

## 手动工具入口

- [本机HTTP隧道](../tool/localtest-via-ssh-tunnel/README.md)：只做端口转发，保持终端前台，Ctrl+C或关闭终端结束。
- [本机远程服务管理](../tool/manage-service-via-ssh-tunnel/README.md)：一次SSH登录执行固定操作，命令完成断开，不保持隧道。
- [服务器本地服务管理](../tool/manage-service/README.md)：在服务器Deploy终端执行，支持prepare/start/restart/stop/status/logs及中文启动/重启/停止。

日常由用户自己建立Web隧道；Agent仅在必要Web测试期间临时建立，测试结束立即关闭，不跨任务保留。共享tool/ssh-connection.ps1只解析参数，不建立连接或管理服务。详细命令集中在各目录说明，不在这里重复维护。

## SSH隧道与TOTP扫码

Gateway由codex-web-gateway监听127.0.0.1:3210（客户）和3211（后台），页面/API各自同源，Cookie和路由隔离。正式外部测试端口仍13577/24688；站点/HTTPS另行部署，防火墙由用户处理。隧道建立在用户浏览器所在电脑，仅绑定本机127.0.0.1，分别转发上述两个远端回环端口；本机端口可选空闲值。实际状态见status，地址只有手动建立成功后才可用；私有Windows凭据不构成Linux接续前提。

1. 首次在SSH隧道后台地址打开页面，直接显示TOTP二维码，不输入初始化令牌、不设置管理员账号或密码。
2. 扫码后输入身份验证器的6位动态码确认；确认前仅有10分钟绑定/退出权限，不能管理客户。二维码在浏览器本地生成，手工密钥是折叠备用项；重新生成会替换待绑定密钥。
3. 确认后旧绑定会话失效，后续后台登录只输入TOTP。SHA1/6位/30秒、相邻一步容差、成功动态码防重放保持；刚用过的码不能立即再用于登录。
4. 已绑定的旧数据库保留原密钥及客户信息，旧管理员密码不能继续登录；不因发布重新配对。旧root-only初始化令牌文件可能仍在，现行程序不读取、不要求，也不自动删除；新版准备源码不再生成这些文件。
5. 绑定/退出/会话失效时清除页面中的密钥及二维码，不把真实二维码截图保存到验收。无自动密钥重置入口，遗失验证器须用户授权维护。

初始化/绑定要求真实环回连接、127.0.0.1或localhost Host且无Forwarded/X-Forwarded/Via/X-Real-IP转发头，反向代理不能绑定。为避免其他本机Linux客户在首次使用时抢绑，生产Linux额外核对内核TCP连接记录中的实际对端UID必须是codex-web-deploy；不接受自报用户名或HTTP头，无法核实则停止绑定，不新增令牌输入或sudo授权。直接隧道HTTP使用环回Cookie，反代HTTPS使用Secure Cookie；不得删除代理转发标记来绕过绑定限制。

## 继续验收

单UID回归、合成JSONL、RFC向量及可加载页面不能替代真实双UID/CLI/G0验收。用户先完成扫码绑定、创建Web测试账号并选择健康Worker，再用原终端正常Codex会话核对历史/增量/刷新恢复和文件主链。目录重命名/恢复、完整预览缩略图及完整监听/工具事件等缺口仍在R01交接，不自动开启R02/R03。
