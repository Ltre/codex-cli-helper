# Gateway 账号创建

[create-gateway-user.sh](create-gateway-user.sh) 只创建 `codex-web-gateway` 系统用户和同名主组，用于隔离公共 Web Gateway 与业务用户的 Worker／Codex CLI。Gateway 负责 Web 登录、绑定和转发，不能直接获得各用户 HOME 或服务器管理权限。

适用 Ubuntu／Debian，使用 `/bin/sh`。不创建 HOME、项目或配置目录，不安装软件，不创建服务，不修改现有业务用户或 Codex。目录、Socket 权限和 systemd 配置等到实际部署时再准备。

先将 [REVIEW-PROMPT.md](REVIEW-PROMPT.md) 交给服务器 Codex 校验，再由管理员执行：

```sh
sh create-gateway-user.sh        # 已在 root 终端
# 或：sudo sh create-gateway-user.sh（使用已有管理员账号）
```

也可将脚本完整内容粘贴到 root 终端；子 Shell 内执行，报错不会退出登录 Shell。无需账号密码或 SSH 信息，不给业务用户增加 sudo。

已有同名用户时提示并跳过，不改账号；已有同名组时停止。跳过不代表该账号权限已经核验。脚本创建新账号时使用系统 UID、独立组、nologin、锁定密码及空附加组；整机 sudoers 等额外授权仍由服务器侧校验。

本次未在 Linux 服务器执行；不将 Windows 上的 Bash 检查当作服务器验证。参数依据 [useradd 官方手册](https://manpages.debian.org/trixie/passwd/useradd.8.en.html)。


部署身份使用 [codex-web-deploy](../create-deploy-user/README.md)；项目目录 /opt/codex-web-monitor/ 的检查、创建与发布权限由 Deploy 创建脚本准备。Gateway 保持本目录原创建脚本的 nologin 运行身份，由 systemd 使用 User=codex-web-gateway 启动程序；本目录不准备项目目录或 SSH 部署权限。现有正确的 Gateway 账号不需要重建。

Web运行时的客户文件、全局数据库、配置与日志写入范围见[部署身份与运行文件边界](../../doc/research/deployment-permissions.md)；它是待实现/实测的边界约束，不代表账号脚本已配置完整运行隔离。
