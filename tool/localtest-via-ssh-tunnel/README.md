# 手动建立前后台SSH隧道

在本机Windows的项目根目录，由你手动执行：

```powershell
.\tool\localtest-via-ssh-tunnel\start-tunnel.ps1 -Profile profile_SG_TEST
```

也可直接进入本脚本所在目录执行，无需回到项目根目录：

```powershell
.\start-tunnel.ps1 -Profile profile_SG_TEST
```

脚本按自身位置查找仓库和默认连接配置，不依赖终端当前目录。

自定本机端口：

```powershell
.\tool\localtest-via-ssh-tunnel\start-tunnel.ps1 -Profile profile_SG_TEST -FrontPort 13578 -AdminPort 24689
```

若当前PowerShell禁止运行本地脚本，可由你手动选择仅对这次进程放行，不修改系统执行策略：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\tool\localtest-via-ssh-tunnel\start-tunnel.ps1 -Profile profile_SG_TEST
```

默认本机前台13577转发服务器127.0.0.1:3210，后台24688转发3211；页面/API各自同源。只有SSH认证和端口绑定成功后地址才可用。隧道保持在终端前台，不使用后台参数；Ctrl+C或关闭终端窗口即可关闭；脚本不抢占端口、不终止其他SSH、不重启服务、不配置防火墙。

SSH 认证成功后，脚本会等待两个本机转发端口真正监听，再显示访问地址并检查前后台 HTTP。隧道就绪与服务器 Web 可用分开报告。监测只使用本 PowerShell 进程内的短时线程，SSH 同步占用当前终端，退出后停止监测。

每次启动都从本地 `.local/deploy-setup/deploy-setup.json` 读取所选 `-Profile` 的当前端口和认证配置。已有 `password` 时直接交给原生 `ssh.exe` 认证，留空时由终端提示；密码不进入命令行或日志。另可传 `-ConfigFile` 和 `-KnownHostsFile`。密钥路径相对于配置文件所在目录。

脚本自动复用项目或 Windows 用户已经信任的主机密钥。同一主机更换端口时，只有新端口返回的公钥与已信任的公钥一致，脚本才会将该端口记录写入 `.local/deploy-setup/known_hosts`。该文件由 Git 忽略。陌生或不匹配的主机密钥会停止连接。

由用户执行建立隧道；Agent仅在必要Web测试期间可临时建立隧道，测试结束立即关闭，不跨任务保留。Linux现场接续时，隧道仍须建立在浏览器所在电脑；通用说明见[部署与预览](../../doc/r01-build-and-deploy.md)。

本目录脚本仅创建两个HTTP端口转发，不调用sudo/systemctl/服务管理入口。远程管理另用[一次SSH命令脚本](../manage-service-via-ssh-tunnel/README.md)；服务器现场直接管理另用[服务器脚本](../manage-service/README.md)。
