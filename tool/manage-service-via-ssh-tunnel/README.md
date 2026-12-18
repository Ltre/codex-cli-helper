# 从个人电脑远程管理服务器服务

在本机Windows项目根目录手动执行，默认status：

```powershell
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Profile profile_SG_TEST -Action status
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Profile profile_SG_TEST -Action prepare
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Profile profile_SG_TEST -Action start
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Profile profile_SG_TEST -Action restart
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Profile profile_SG_TEST -Action stop
.\tool\manage-service-via-ssh-tunnel\manage-server.ps1 -Profile profile_SG_TEST -Action logs
```

也可直接在本脚本所在目录执行，无需回到项目根目录：

```powershell
.\manage-server.ps1
.\manage-server.ps1 -Profile profile_SG_TEST -Action restart
```

默认在仓库的 `.local/deploy-setup/deploy-setup.json` 中选择 `-Profile`，也可传 `-ConfigFile` 或 `-KnownHostsFile`。省略 Profile 时，单项自动选中，多项由终端提示选择。

也支持中文Action：启动、重启、停止。prepare使用服务器上已安装的受限helper模板写入/重写项目systemd定义，不清空业务数据库或TOTP。

认证和主机密钥规则与 Web 隧道相同。配置已有密码时自动认证，留空时在终端输入。每次读取当前 Profile，自动复用已核验的主机身份。该脚本只接受上述固定的操作。[Web 隧道说明](../localtest-via-ssh-tunnel/README.md)

该脚本通过一次SSH远程命令调用固定sudo入口，完成后自动关闭连接，不保持Web端口转发。Web预览使用[localtest脚本](../localtest-via-ssh-tunnel/README.md)；已经登录服务器后直接管理则用[服务器本地脚本](../manage-service/README.md)。

不会启动-N/-L长连接隧道、不转后台；管理命令完成后SSH进程自然结束。logs也只是固定数量项目日志，不持续follow。
