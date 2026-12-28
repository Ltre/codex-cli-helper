# Windows 桌面文件传输工具

桌面端使用 Go Unison。左栏浏览本地目录，右栏经前台 Web 接口访问当前账号运行环境的上传目录。右栏的 `/` 对应服务端 `~/mydir/codex/upload/`。文件和目录由用户手动加入上传或下载队列。

## 构建与启动

Windows 安装 Go 1.27.3 或更新版本后，在仓库根目录运行以下命令。

```powershell
.\tool\build-desktop\build.ps1 -All
.\dist\desktop\SG_PROD\CodexCH.exe
```

默认读取本地 `.local/deploy-setup/deploy-setup.json`。`-All` 为配置里的每个 Profile 生成 `dist/desktop/<Profile>/CodexCH.exe`，也可使用 `-Profile <Profile>` 只编译其中一个。Windows 文件属性的「文件说明」显示 `CodexCH (<Profile>)`。编译号采用新加坡时间 `YYYYMMDD.HHmmss.SSS`，可在标题栏「？」和发布后的 Web 下载页核对。每条接口须填写 `id`、`name` 和 `api`，主、备用线路可以重复填写。第一次运行使用第一个 `id` 为 `main` 的前台接口。可通过 `-url` 临时指定前台地址。使用本地隧道线路前，先按说明开启隧道。[SSH 隧道说明](../../tool/localtest-via-ssh-tunnel/README.md)

## 登录与传输

未登录时显示居中的账号和密码表单。登录后，右上角下拉菜单可选择已有账号或「登录其它账号」。运行数据保存在 `%USERPROFILE%\.codexch_<Profile>`，例如 `%USERPROFILE%\.codexch_SG_TEST`。Windows 使用当前用户的 DPAPI 保护登录会话和设备凭据，启动时向服务端验证会话。首次使用新目录、切换 Windows 用户或更换机器时重新登录。测试阶段旧数据保留在原目录。

启动时按接口地址、账号和运行环境恢复选择和本地目录。同一 Windows 用户的同一 Profile 可以从不同目录启动，使用同一份数据。环境暂时缺项或本地目录暂不可用时，界面显示当前可用环境或用户主目录，之前保存的选择仍可恢复。选择记录在 `last-workspace.json`，本地目录记录在 `local-folders.json`。

两侧提供路径导航、刷新、详情和宫格。单击选择，双击目录进入。右键菜单提供重命名及删除，本地工具栏另可用 Explorer 打开当前目录。上传或下载前在同一窗口确认源和目标。传输队列分别统计文件数、目录数、已传与总字节数。上传为橙色，下载为绿色，文件页队列最高占窗口高度 35%，可收起为底部摘要。目标已存在时保留原内容。远程删除移入项目回收站。本地删除确认后仅清理经过校验的所选项目。

每项任务最多包含 3000 个条目，单文件最多 100 MiB。上传沿用 Web 的类型、路径与内容校验，遇到不支持的文件会显示原因。下载先写同目录临时文件，大小一致时再排他发布，部分成功的文件在取消或失败后会保留。

「工作区」可按当前运行环境中已指定目录的会话浏览文件。目录变化后自动更新，保留未变化的列表项。原有「文件传输」继续使用网盘的上传目录。

## 自动更新

登录后客户端在后台检查对应 Profile 的发布清单。下载并验证签名、大小和 SHA-256 后，标题栏显示「检测到更新！」。可点击安装，也会在关闭窗口或闲置超过五分钟时安装并重启。正在传输时延后闲置触发。启动失败后恢复原版，并等待下一份更新包。

从本地发布输出目录运行时，Windows 可能把正在使用的旧映像重命名为 `CodexCH.exe~RF….TMP`。更新器确认同目录的 `CodexCH.exe` 与已签名的候选包内容相符后直接重启该文件。更新准备失败会显示具体原因，仍可正常关闭客户端。

`test/desktop/run.ps1 -Native` 验证两账号恢复、文件传输、工作区增量刷新及签名更新。可在隔离环境将 `CODEXCH_TEST_OLD_EXE`、`CODEXCH_TEST_NEW_EXE` 指向按时间顺序构建的两份 `UPDATE_TEST` Profile 的 `CodexCH.exe`，再运行该测试，用实际 Windows 窗口核对编译号和更新重启。
