# Go Unison 桌面客户端考察

关联第 8 条，2026-12-06。用户明确指定的项目是 `github.com/richardwilkes/unison`，一个 Go 桌面 GUI 工具包，支持 Windows、macOS 和 Linux。本报告替换先前将 Unison 当作文件同步程序的错误结论。[Unison 官方仓库](https://github.com/richardwilkes/unison)

## 两个视图

1. **Codex 工作台**。在桌面程序内嵌现有客户 Web 前台，沿用现有客户登录、运行环境选择和会话功能。
2. **目录管理**。显示本地目录及对应云端目录，可进入目录查看文件。使用后台备注名切换运行环境，客户无需看到 Linux UID。逐文件显示上传中、下载中或已同步，上传用红色、下载用绿色，进行时显示百分比。

源码路径为 `apps/desktop/`，构建产物路径为 `dist/desktop/`。

## 上游核对与可行性

| 能力 | 核对结论 |
| --- | --- |
| 目录视图和传输反馈 | Unison 的 `Table` 支持层级显示，`ProgressBar` 可以展示逐文件进度。传输模块需要提供环境 ID、文件、方向、已传字节和总字节。Go 后台任务通过 `InvokeTask` 把变化交给 UI 线程。 |
| 在程序内嵌入 Web 工作台 | 在 Unison 的公开 API 中未查到内嵌 WebView 控件。其 `OpenBrowser` 会交给系统浏览器打开链接。若保留同一桌面程序中的工作台视图，须另接 WebView，并在目标平台验证同一窗口中的布局、焦点、剪贴板、文件选择与授权跳转。Windows 可以考察 WebView2，当前尚未验证它与 Unison 的同窗口集成。 |
| 本地目录映射到云端 | Unison 负责界面。目录直接挂载或保持远端副本的实现方式仍待选型。挂载和同步是两种不同文件行为，后续需要确认远端可见性、断线恢复及逐文件进度是否都能满足。每个目录映射用服务端授权的环境 ID 区分，备注名只用于显示。 |
| 云端目录禁止执行 | 要求在服务端落实。Linux `noexec` 可以阻止直接执行挂载内的文件。选择挂载和执行策略时还要验证解释器读取脚本的场景，并验收其他运行环境无法访问该目录。 |

技术出处：[Unison API](https://pkg.go.dev/github.com/richardwilkes/unison) · [WebView2 托管方式](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/windowed-vs-visual-hosting) · [Linux mount 选项](https://man7.org/linux/man-pages/man8/mount.8.html)

本次依据上游公开说明完成静态考察。Unison 与 WebView 同窗口共存、实际目录挂载或同步、传输进度及禁执行均待原型验证。

## 2026-12-06 实施更新

Q-261206-2 已实现 Windows 首版，真实 Unison 窗口中的 WebView2 执行了本机夹具的 JavaScript。同步客户端通过前台已认证的接口维护云端副本，服务器按环境启用独立的 noexec 数据挂载。云端实际 Worker 仍待启用并联测。[桌面使用说明](../desktop-client.md) · [实施验收](../acceptance/20261206-R01-auto-Q-261206-2前后台与桌面复验.md)
