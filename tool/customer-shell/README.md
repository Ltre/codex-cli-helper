# DEPLOY 客户维护终端

新服务器取得完整的 [create-deploy-user 目录](../create-deploy-user/README.md)，由 root 一次运行 `sh create-deploy-user.sh`。独立安装入口 `install.sh` 仍可用于已有服务器，仅安装本服务。系统 Python 需为 3.9 或更新，守护程序和客户端、systemd 模板、运行目录及已有客户的许可都由安装器准备。

DEPLOY 登录后可运行以下命令。

```sh
codexch-customer-shell codex-user-example
codexch-customer-shell --timeout 60 codex-user-example -- id
codexch-customer-shell codex-user-example -- bash -lc 'pwd; ls -ld .codex'
```

客户端保留 EXEC 的 stdout、stderr 和退出码，超时返回 124。交互模式使用 PTY，退出或断开时清理运维进程组。每个客户至多四条同时执行的运维连接。生成 Shell 前校验 root 管理的许可、客户 UID、Linux 组及 HOME 身份，并在套接字上校验 DEPLOY 的内核身份。Unit 独立于业务，使服务重启时不干扰客户运维入口。

创建客户时，项目原受限管理入口在登记客户后启用该客户的监听。删除客户时，原清理流程先停止监听和所属运维会话、撤销许可，再删账号。历史客户授权以 root 管理的 Worker UID 登记和 Linux 客户标记为依据。日志可在相应的 systemd 客户单元查询，只记录连接身份、目标、模式和退出状态。
