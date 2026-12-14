# 服务器手动管理项目服务

在Linux服务器，以codex-web-deploy账号执行。源码脚本可放在自己的工作区，不需要放到/root；当前目录不限，下面命令中的路径按实际工作区调整。

```sh
sh tool/manage-service/manage-server.sh start
sh tool/manage-service/manage-server.sh restart
sh tool/manage-service/manage-server.sh stop
sh tool/manage-service/manage-server.sh status
sh tool/manage-service/manage-server.sh logs
sh tool/manage-service/manage-server.sh prepare
```

无参数默认start。prepare按已安装的root受限helper模板写入/重写本项目受管systemd定义并daemon-reload，准备管理Socket；不是清空数据库、重建Linux客户或重新生成TOTP。修改helper本身仍需管理员审查安装，不能用本脚本任意改root文件。

start/restart/stop/status/logs调用该固定helper管理本项目服务，不接受任意服务名/路径/命令，不配置防火墙、不自动安装依赖或发布构建。首次prepare前，/opt/codex-web-monitor/runtime/bin/node及dist/server/entry.js须已发布；脚本不把未部署主机伪装成已启动。

Gateway保持codex-web-gateway运行，管理进程使用Deploy，客户Worker各用自己的Linux UID。Socket激活的Worker在首次业务请求后才可能启动进程，不能把Socket监听当完整健康通过。

这份脚本只管理服务器服务，不建立SSH隧道。浏览器所在Windows电脑使用[手动隧道脚本](../localtest-via-ssh-tunnel/README.md)。

也接受中文子命令：启动、重启、停止，分别映射start/restart/stop；prepare/status/logs保留英文。本目录在服务器本地执行；个人电脑远程管理使用../manage-service-via-ssh-tunnel/manage-server.ps1。

## 升级项目所用的 Codex

以 `codex-web-deploy` 身份执行 `sh tool/manage-service/upgrade-codex.sh x.y.z`，其中 `x.y.z` 为明确选定的稳定版本。脚本安装和核验项目私有的 npm 启动器及对应 Linux 架构包。执行后按提示用本目录的服务脚本重启。后续重新发布会使用该发布的 `package-lock.json`，需要长期保持新版本时应同步更新项目依赖版本及锁文件。
