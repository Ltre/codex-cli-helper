# 手动建立前后台SSH隧道

在本机Windows的项目根目录，由你手动执行：

```powershell
.\tool\localtest-via-ssh-tunnel\start-tunnel.ps1
```

也可直接进入本脚本所在目录执行，无需回到项目根目录：

```powershell
.\start-tunnel.ps1
```

脚本按自身位置查找仓库和默认连接配置，不依赖终端当前目录。

自定本机端口：

```powershell
.\tool\localtest-via-ssh-tunnel\start-tunnel.ps1 -FrontPort 13578 -AdminPort 24689
```

若当前PowerShell禁止运行本地脚本，可由你手动选择仅对这次进程放行，不修改系统执行策略：

```powershell
powershell.exe -ExecutionPolicy Bypass -File .\tool\localtest-via-ssh-tunnel\start-tunnel.ps1
```

默认本机前台13577转发服务器127.0.0.1:3210，后台24688转发3211；页面/API各自同源。只有SSH认证和端口绑定成功后地址才可用。隧道保持在终端前台，不使用后台参数；Ctrl+C或关闭终端窗口即可关闭；脚本不抢占端口、不终止其他SSH、不重启服务、不配置防火墙。

输入SSH密码后，脚本会等待两个本机转发端口真正监听，再显示“SSH隧道已建立”和访问地址；随后分别检查前后台HTTP接口并给出结果。隧道就绪与服务器Web可用分开报告：服务没启动时会明确提示HTTP检查未通过，不伪称页面可访问。监测只使用本PowerShell进程内的短时线程，SSH仍同步占用终端前台，SSH结束立即停止监测；没有额外后台隧道或服务器监测进程。

读取私有.local/remote-test/ssh-connection.json中的host/port/username，可选privateKeyPath；password字段不用于认证，OpenSSH在终端交互认证，也可用已有SSH Agent。相对私钥路径从仓库根计算。主机密钥同时使用Windows用户目录下已核验的`.ssh/known_hosts`（含`known_hosts2`）和可选的项目`.local/remote-test/known_hosts`；项目文件缺失或为空不会屏蔽用户已有记录。保持严格校验，不自动信任未知主机；首次连接需要先独立核验目标主机及端口的密钥，密钥不匹配时停止，不通过关闭校验绕过。不要提交这些私有文件，也不要把密码作为命令行参数或终端日志保存。

由用户执行建立隧道；Agent仅在必要Web测试期间可临时建立隧道，测试结束立即关闭，不跨任务保留。Linux现场接续时，隧道仍须建立在浏览器所在电脑；通用说明见[部署与预览](../../doc/r01-build-and-deploy.md)。

本目录脚本仅创建两个HTTP端口转发，不调用sudo/systemctl/服务管理入口。远程管理另用[一次SSH命令脚本](../manage-service-via-ssh-tunnel/README.md)；服务器现场直接管理另用[服务器脚本](../manage-service/README.md)。
