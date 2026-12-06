# 客户 Codex 交互与验证边界

本次已确认需求扩展原来的纯监控范围，决定见[十项变更](../../prompt/routemap/change-requests/20261205-十项反馈修复与主体交互补齐.md)。Rollout 历史与文件服务继续独立；交互按需启动原生 App Server，不向浏览器暴露原生 RPC。

服务器现有 Codex 进程属于 UID1000，其安装位于该用户 `~/.node/`；运行中 daemon 的路径标明 0.174.0。Deploy 的默认 PATH 没有 CLI 不能证明服务器未安装。项目另固定 `@openai/codex@0.174.0` 作为发布依赖，不改写现有客户安装；版本、参数、握手及元数据操作在目标服务器实测，不用 Windows 版本代替服务器结论。

每位客户的 Worker 和 CLI 使用同一个普通 UID，HOME/CODEX_HOME 固定到该客户，不复用其他用户认证。登录 Codex 仍由该客户在服务器终端完成；后台 TOTP、客户 Web 密码、Linux 密码、OpenAI 登录各自独立。新建会话不消耗模型额度；发送消息前检查本实例登录，未登录不发送。

页面提供会话新建/置顶/删除、消息输入、模型及推理强度、已上传图片/粘贴图片附件、回复增量、停止和额度查询。置顶信息存于该 Worker 的私有 SQLite。删除使用原生 `thread/delete`，确认文案明确永久删除原始记录及派生子会话，不做手工猜测路径的文件删除。CLI 不支持操作时返回具体错误，不假装完成。

普通历史仍来自 `~/.codex/sessions`；Web 新建线程在私有索引中保留，等落盘后与 Rollout 合并。回复活跃时约400ms查询一次增量状态，历史约2秒；已有文件轮询/Socket.IO 不依赖交互进程。浏览器退出/身份变化清除草稿、图片附件和额度，拒绝接受旧身份的延迟响应。

## 宿主权限与技能读取

用户已要求技能读取按宿主普通 UID 范围执行。产品交互选择外部隔离：systemd 保持 NoNewPrivileges、空 capabilities、ProtectSystem=strict、ProtectHome=tmpfs，只挂载该客户整个 HOME 可写，其他 HOME 隐藏；上传和回收站位于同一个 HOME 挂载，避免 EXDEV。Gateway 仍不直接访问客户 HOME。

CLI 启动前检查自身实际 `/proc` 身份/能力及挂载：普通 UID、禁止提权、零有效 capabilities、只读系统和 `/home` tmpfs、该客户 HOME 单独可写。未满足就拒绝启动交互，文件/历史继续提供。验证后只对该子进程应用 CLI 启动参数，并在 turn 使用官方 `externalSandbox` 协议；不修改宿主 userns、安全策略、现有 CLI 配置文件或现有认证文件。浏览器不能传入自定义命令、路径、环境、审批或沙箱模式。

这只属于本产品的执行环境，与开发 Agent 自身的权限规则无关。真实技能文件读取、跨 UID 拒绝及已登录模型回合仍需相应实测；配置检查和空白 HOME 协议测试不能替代它们。

接口依据：[官方 App Server](https://developers.openai.com/codex/app-server/)、[配置参考](https://developers.openai.com/codex/config-reference/)，并结合目标服务器 0.174.0 的实际 `--help` 和协议检查；官网可能更新，固定版本的实测证据优先用于兼容判断。

## 三轮安排

R01补齐主要交互和基本文件操作；额度上下半圆弧与详情先作为本次基础界面交付，真实余额/重置时间需登录账号验证。R02完成图像方块矩阵呈现、技能读取与跨UID实测、增量恢复/额度刷新等细节。R03完善网盘、交互和总验收。不增加轮次，也不将模型/图像真实请求尚未执行写成通过。


## 现有服务器的 Worker 模板更新

目标 VPS 实测原 ProtectHome=tmpfs 生成的 /home 为 root:root/1777 且挂载可写，属于真实配置缺陷。项目改用显式 TemporaryFileSystem，为 /home、/root、/run/user 指定模式和只读选项，再用已有每客户 drop-in 只把自己的 HOME 设为可写。启动时仍核对有效 UID、进程能力、系统根目录、掩蔽目录属主和写权限、客户唯一挂载与自身 HOME 属主。系统配置及诊断以实际 Worker 命名空间为准。

现有服务器由 root 一次升级受保护的生成器，后续 deploy.ps1 在模板有变化时按统一流程准备；定义一致时继续跳过重写。新服务器的 create-deploy-user.sh 会校验配套生成器包含本次修正。

## 多运行环境与 Web 授权

每个 Web 客户可绑定多个受管 UID，前台用备注名切换。Worker 以对应普通 UID、客户 HOME 和 HOME/.codex 使用共享 CLI。Web 启动 App Server 后先检查可用登录状态。只有授权就绪才挂载工作台、请求会话、文件与额度。设备码优先，另有 ChatGPT 浏览器登录及 API Key；浏览器若回到本机回调页，页面支持手动回传该回调 URL。常用提示词随 Web 客户账号保存，模型和强度各自随会话保存。

后台受管 UID 的终端由对应 Worker 启动普通用户 Bash 登录 shell，经管理员 TOTP 会话打开，过期关闭。Web 审批只处理当前会话的原生审批请求，决定传回 App Server，仍适用 Worker 的宿主隔离。现场证据和待实测项目见[本次自动验收](../acceptance/20261206-R01-auto-多运行环境与登录界面复验.md)。

## Q-261206-2 交互更新

回复和公开进展通过短时长轮询随 Worker 事件返回，历史读取独立。回显使用公开思考摘要和命令／文件等步骤状态。原生删除无法完成时页面可明确确认只从 Web 列表移除。管理员验证后的新会话为 15 天，同一会话可重新接入仍保留的受管终端。复验和遗留见[本次记录](../acceptance/20261206-R01-auto-Q-261206-2前后台与桌面复验.md)。
