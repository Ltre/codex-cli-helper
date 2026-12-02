# 交给服务器 Codex 的校验提示词

请校验同目录的 `create-gateway-user.sh`，先阅读脚本及 `README.md`。本次只校验，不执行或 source 脚本，不修改服务器，不安装检查工具。

创建目的：项目是 Codex CLI Web Monitor，在网页查看各用户已有的 Codex CLI 会话并管理其上传文件。架构为统一 Web Gateway + 每个普通 Linux 用户独立 Worker。Gateway 负责 Web 登录、账号绑定、前端、实时通信和受限转发；Worker 以对应用户 UID 处理自己的文件和会话，CLI 由本人在原终端操作。

这个账号专用于公共 Gateway，将它与业务用户的私人环境隔离，不应有 sudo、创建 Linux 用户或读取用户 HOME／Codex 凭据的权限。脚本由管理员一次性执行，不代表运行中的服务需要管理权限。

本次只需要创建一个系统用户 `codex-web-gateway` 及同名主组。不要扩展为部署脚本，不建 HOME、应用目录、配置或服务，不安装 Node/Codex，不开放端口；这些等实际部署时再按需准备，避免空目录和占位配置残留。

请在实际服务器检查：

1. `sh -n create-gateway-user.sh` 是否通过；实际 `/bin/sh`、`useradd` 参数及所需基础命令是否可用。已有 ShellCheck 可使用，不为校验安装软件。
2. 是否确实使用非 UID 0 的系统账号、独立主组、nologin、默认锁定密码、无附加组、不创建 HOME。
3. 同名用户存在时是否原样跳过、同名组存在时是否停止，是否可能误改业务用户。跳过不能被解释为已核验旧账号。
4. 脚本是否只增加该用户和同名组，未创建额外项目资源，未读取或输出密码、密钥、Token、SSH 连接信息或 Codex 认证内容。
5. 当前服务器是否有会额外授予这个账号权限的 sudoers／组等规则；在已有权限下只读核对，不能把“脚本没授予 sudo”泛化为“整机已经安全”。权限不足就列出未验证项。

输出：可执行／需要修改／信息不足；实际检查命令与结果；如有问题给出行号、触发条件及最小修正建议。不要为了形式复杂化脚本或扩展任务。账号创建、目录和 Socket 权限、systemd 运行隔离的实测结果不能互相替代。

我明确要求实际创建前，不执行脚本或自动修复。报告不包含任何认证秘密或服务器连接信息。


部署身份使用 [codex-web-deploy](../create-deploy-user/README.md)；项目目录 /opt/codex-web-monitor/ 的检查、创建与发布权限由 Deploy 创建脚本准备。Gateway 保持本目录原创建脚本的 nologin 运行身份，由 systemd 使用 User=codex-web-gateway 启动程序；本目录不准备项目目录或 SSH 部署权限。现有正确的 Gateway 账号不需要重建。
