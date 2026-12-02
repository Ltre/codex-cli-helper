# Gateway 登录、部署与运行账号

用户已明确要求同一个 `codex-web-gateway` 账号用于 SSH 登录、部署和运行本项目。旧版 nologin 服务账号不满足该用途，已被本目录新版脚本替代。

由服务器管理员在本目录执行，先删除旧账号，再创建新版：

```sh
sh delete-gateway-user.sh
sh create-gateway-user.sh
```

- [创建脚本](create-gateway-user.sh)：创建一个普通低权限账号、同名主组、`/home/codex-web-gateway`（0700），Shell 为 `/bin/bash`；使用 `passwd` 交互设置登录密码，不打印或保存密码，不授予 sudo。
- [删除脚本](delete-gateway-user.sh)：仅移除账号及同名空组，不用 `-r`、`-f`，不删除 HOME／项目文件，不强杀进程。若账号正在使用，由系统命令拒绝删除。
- 当前旧账号原本没有 HOME，删除后可直接新建；若以后已有 HOME，新建脚本会停止，不覆盖或自动改权。应先检查并处理旧数据，不要直接递归删除。
- 用户只能在自己有权限的位置发布、运行程序；拥有登录 Shell 不会增加管理权限。实际 SSH 登录仍使用服务器现有 SSH 策略；此脚本不改 sshd、不安装依赖、不建项目目录或服务。
- 先前 QWEN 报告校验的是旧版，不能作为新版验证结果。本次新版未在 Linux 执行，也没有在 Windows 上运行 Bash 测试。

服务器校验用同目录 [REVIEW-PROMPT.md](REVIEW-PROMPT.md)。密码、密钥和部署连接信息只放受保护的私有配置，不放聊天、命令参数或日志。

参数语义依据 [useradd](https://manpages.debian.org/trixie/passwd/useradd.8.en.html)、[userdel](https://manpages.debian.org/trixie/passwd/userdel.8.en.html)、[groupdel](https://manpages.debian.org/trixie/passwd/groupdel.8.en.html) 手册。
