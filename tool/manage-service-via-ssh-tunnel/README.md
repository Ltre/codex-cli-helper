# 从个人电脑远程管理服务器服务

在本机Windows项目根目录手动执行，默认status：

```powershell
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Action status
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Action prepare
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Action start
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Action restart
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Action stop
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Action logs
```

也可直接在本脚本所在目录执行，无需回到项目根目录：

```powershell
.\manage-server.ps1
.\manage-server.ps1 -Action restart
```

脚本按自身位置查找仓库和默认连接配置，不依赖终端当前目录。

也支持中文Action：启动、重启、停止。prepare使用服务器上已安装的受限helper模板写入/重写项目systemd定义，不清空业务数据库或TOTP。

复用[SSH连接配置读取函数](../ssh-connection.ps1)，凭据/主机密钥规则见[Web隧道说明](../localtest-via-ssh-tunnel/README.md)：用户已有的已核验记录与可选项目记录同时使用，保持严格校验。密码由你在终端输入，不作命令行参数、不写日志。只允许上述固定操作，不接受任意服务名、路径或Shell命令。

该脚本通过一次SSH远程命令调用固定sudo入口，完成后自动关闭连接，不保持Web端口转发。Web预览使用[localtest脚本](../localtest-via-ssh-tunnel/README.md)；已经登录服务器后直接管理则用[服务器本地脚本](../manage-service/README.md)。

不会启动-N/-L长连接隧道、不转后台；管理命令完成后SSH进程自然结束。logs也只是固定数量项目日志，不持续follow。
