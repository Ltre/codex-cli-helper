# R01当前构建与部署入口

这份说明区分已验证命令与尚待安装的生产链路；当前进度见[总表](dev-progress/status.md)。本轮源码为可构建原型，尚未完成R01或开放生产服务。

最新现场：用户已报告新版Deploy创建成功，本次新SSH只读检查已成功；账号准备门槛已推进，下面的实际发布/初始化尚未执行。客户页面及其API共用13577，管理页面及其API共用24688；旧3210及manager的Linux创建/Worker串联留待部署开发阶段适配。见[阶段与双入口决定](../prompt/routemap/change-requests/20261203-账号准备与部署分阶段及测试端口.md)。

## 已验证的构建和测试

运行时为Node22.23.5，依赖按package-lock锁定。Windows使用项目私有Node运行TypeScript/Vue检查、构建和API测试，不执行本地Bash。标准Node22环境可使用：

~~~sh
npm ci
npm run typecheck
npm test
npm run build
~~~

产物在dist/server及dist/web。生产依赖另用npm ci --omit=dev安装在发布目录；Node运行时为/opt/codex-web-monitor/runtime/，不改服务器全局Node。历史曾以Deploy发布并验证；随后旧账号清理删除了该发布目录的运行时/产物。本次只读检查确认尚未重新发布，不将历史PASS当现存安装。

Windows单测6 PASS、Linux专用链接检查1 SKIP；目标Linux同一7项全部PASS。覆盖SQLite初始化竞争/认证撤销、路径/文件不覆盖、上传下载/超限清理、链接拒绝、合成JSONL半行与重复文本、权限/CSRF/来源和管理输入拒绝。另以普通Deploy真实传递fd3激活管理进程，非法请求400，未调用sudo。合成JSONL不是实际Codex兼容基线，单UID测试不是双UID隔离验收。

## 首次生产服务安装前

用户已执行新版[Deploy准备工具](../tool/create-deploy-user/README.md)，本次只读查询确认两个root辅助入口的元数据及限定sudo存在；不再要求重复创建Deploy或自行赋予新权限。后续固定prepare/Worker登记/启停等由Deploy执行，无需每次再请求管理员。修改root辅助源码、系统软件安装和未知系统冲突仍由管理员处理。

实际产物就绪后，以Deploy执行：

~~~sh
printf 'prepare\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'worker 1000\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'worker 1001\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'start\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'status\n' | sudo -n /opt/codex-web-provision/manage-services
~~~

1000/1001仅为本机已观察到的普通账号UID，必须先核验HOME/组/权限及真实CLI环境；不是可直接在任意主机照搬的固定客户编号。生产主入口只监听127.0.0.1:3210；管理与Worker仅接受systemd的唯一fd3 Socket，不开公网端口。域名/TLS按工具说明配置后，再进行浏览器/安全验收。

初始化管理员的令牌由prepare随机生成，Gateway与Deploy各读自己的root保护副本。Deploy副本在/etc/codex-web-monitor/bootstrap-deploy.token；仅在用户本人受控终端读取并输入HTTPS初始化页，禁止粘贴到聊天/日志或由Agent打印。Web密码与Linux初始密码独立，程序关闭HTTP正文日志。

## 本轮未完成与门槛

- 新root入口元数据/允许授权查询已核对；首次prepare、真实客户创建/失败恢复及多UID服务/隔离尚未执行；必须先核对有效sudo、运行UID和读写正负向边界。
- 真实Codex版本、正常CLI会话、Rollout格式/落盘时效的G0仍缺证据。当前适配器只读公开event_msg用户/助手文本，隐藏分析/认证事件；不能声明支持全部CLI版本。
- 当前有登录、管理员账号/绑定/开通接口、文件上传/下载/目录/普通文件重命名/回收恢复、会话原型及三栏页面。上传/文件类型与目录边界有基础测试，实际浏览器操作、跨UID转发和完整安全链尚未验证。
- 为避免竞态覆盖，目录重命名/目录恢复尚未开放；回收内容保留。网盘高级功能、预览/缩略图、移动端TAB、流式会话完整恢复和CLI真实兼容仍须继续完成；不把这些硬要求改成N/A。
- 文件列表当前最多2000项、会话索引扫描最多2000个文件/显示500条；这些是原型限制，不是最终需求调整。前端构建有大chunk警告，尚未做拆包及浏览器性能验收。

真实部署/验收通过后再完善使用步骤；不能用本说明替代[详细验收](acceptance/20261203-R01-auto-受限部署与主体原型验证.md)。


## SSH隧道HTTP预览约定

按[已确认决定](../prompt/routemap/change-requests/20261204-SSH隧道HTTP双入口预览.md)，程序能运行后，Agent建立本机127.0.0.1的SSH隧道并验证两个HTTP预览地址，再主动交给用户；本机端口选实际空闲值。客户页面/API和管理页面/API分别同源，前后台路由及Worker串联须先适配；未运行时不提供虚构地址。SSH凭据只从私有配置读取，不写日志。当前未启动程序或隧道，现场见[本次核验](acceptance/20261204-Deploy-manual-新账号创建与部署前核验.md)。
