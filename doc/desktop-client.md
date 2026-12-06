# Codex Windows 桌面客户端

Windows 首版使用 Go Unison 和 Microsoft Edge WebView2。应用内的「Codex 工作台」打开现有前台。「目录管理」按备注名识别运行环境，可选择本地目录、进入各目录查看文件、看上传／下载方向与进度。目录管理连接使用同一个前台 Web 账号，客户端只在内存保留这次目录会话。

## 构建与使用

在仓库根目录执行以下命令。构建环境需要 Go 1.27.3 或更新版本，执行环境需要 WebView2 Runtime。

```powershell
Push-Location apps/desktop
go build -trimpath -ldflags '-H=windowsgui' -o ../../dist/desktop/CodexDesktop.exe .
Pop-Location
.\dist\desktop\CodexDesktop.exe -url http://127.0.0.1:13577/
```

本地预览先用 [SSH 隧道预览脚本](../tool/localtest-via-ssh-tunnel/README.md)启动。也可在应用填入前台 HTTPS 根地址。「目录管理」连接普通 Web 账号后选择运行环境和本地目录。应用会轮流同步当前账号仍授权的各目录，也可点击「立即同步」。每个目录显示可交给 Codex 使用的云端路径。两端同时修改、目标文件有变化或校验失败时会显示「待处理」，保留原文件。单边删除不会自动删除另一侧。

本地目录的变更通过已认证的 HTTPS 或环回入口传输到该环境的服务器副本；Codex 操作的是云端的挂载目录。Windows 首版支持每次同步最多 3000 项及单文件 100 MiB，跳过符号链接。目录配置保存在当前用户配置目录，网页登录 Cookie 由本机 WebView2 用户数据目录管理。Windows 原生测试可执行 `test/desktop/run.ps1 -Native`，普通测试可省略 `-Native`。

## 云端挂载准备

各受管 UID 在自己的 HOME 下有固定的 `~/mydir/codex/desktop/`。创建或刷新 Worker 时，由受保护的服务管理辅助程序生成 `NoExecPaths` 写入该 Worker 独立的 systemd 挂载命名空间。接口检查实际挂载及其属主，确认 `noexec` 后才开放传输。系统的 noexec 阻止直接执行该挂载中的文件；它不限制已有解释器读取文本数据。[Linux mount 文档](https://man7.org/linux/man-pages/man8/mount.8.html)

新主机使用同一版本的完整 Deploy 安装目录做一次 root 初始化即可，安装器会校验并安装包含桌面禁执行配置的服务辅助程序。之后登记 Worker 时会生成所需配置。已安装旧辅助程序的服务器才需要先更新 root 管理的 `manage-services`，再用现有受限 Worker 管理命令刷新相应 UID 并按需重启。桌面目录就绪前，客户端会显示服务端准备状态，此前已存在的普通 Web 功能仍可使用。[Deploy 安装入口](../tool/create-deploy-user/README.md) · [部署权限边界](research/deployment-permissions.md)
