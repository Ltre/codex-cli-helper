# Windows 桌面文件传输工具

桌面端使用 Go Unison。左栏浏览本地目录，右栏经前台 Web 接口访问当前账号运行环境的上传目录。右栏的 `/` 对应服务端 `~/mydir/codex/upload/`。文件和目录由用户手动加入上传或下载队列。

## 构建与启动

Windows 安装 Go 1.27.3 或更新版本后，在仓库根目录运行以下命令。

```powershell
.\tool\build-desktop\build.ps1 -All
.\dist\desktop\profile_SG_PROD\CodexCH.exe
```

默认读取本地 `.local/deploy-setup/deploy-setup.json`。`-All` 为配置里的每个 Profile 生成 `dist/desktop/<Profile>/CodexCH.exe`，也可使用 `-Profile <Profile>` 只编译其中一个。Windows 文件属性的「文件说明」显示 `CodexCH (<Profile>)`。每条接口须填写 `id`、`name` 和 `api`，主、备用线路可以重复填写。第一次运行使用第一个 `id` 为 `main` 的前台接口。可通过 `-url` 临时指定前台地址。使用本地隧道线路前，先按说明开启隧道。[SSH 隧道说明](../../tool/localtest-via-ssh-tunnel/README.md)

## 登录与传输

未登录时显示居中的账号和密码表单。登录后，右上角下拉菜单可选择已有账号或「登录其它账号」。Windows 使用当前用户的 DPAPI 保护 EXE 同目录下数据目录中的 `sessions-*.dat`，启动时向服务端验证会话。把程序和数据目录复制到另一个 Windows 账号或机器后须重新登录。多账号各自使用独立的 Web 会话与运行环境目录状态。密码只用于该次登录。

启动时以最近选中的有效账号和运行环境为准。每个接口地址单独保存上次选中的账号，每个账号单独保存运行环境。每个账号与运行环境组合记住上次成功打开的本地目录。环境已删除时使用该账号的首个可用环境，原目录无法访问时返回本机用户目录。更新 EXE 时保留同目录下的原数据目录。SG_PROD 使用 `data`，SG_TEST 使用 `data-test`，SG_TX 使用 `data-SG_TX`。选择记录在 `last-workspace.json`，本地目录记录在 `local-folders.json`。Windows 同时按当前用户和发布配置在 `%APPDATA%\CodexCH\<数据目录名>` 保存这两项偏好。换目录启动时读取两处较新的有效记录，登录会话仍从 EXE 同目录的数据目录恢复。

两侧提供路径导航、刷新、详情和宫格。单击选择，双击目录进入。右键菜单提供重命名及删除，本地工具栏另可用 Explorer 打开当前目录。上传或下载前在同一窗口确认源和目标。传输队列分别统计文件数、目录数、已传与总字节数。上传为橙色，下载为绿色，文件页队列最高占窗口高度 35%，可收起为底部摘要。目标已存在时保留原内容。远程删除移入项目回收站。本地删除确认后仅清理经过校验的所选项目。

每项任务最多包含 3000 个条目，单文件最多 100 MiB。上传沿用 Web 的类型、路径与内容校验，遇到不支持的文件会显示原因。下载先写同目录临时文件，大小一致时再排他发布，部分成功的文件在取消或失败后会保留。

`test/desktop/run.ps1 -Native` 验证两账号会话、双向传输、短读清理和原生组件状态。UI 位置分别参考 [UI-1～UI-4 的 JPG 与 SVG](../prompt/bug/bug-261206/)。
