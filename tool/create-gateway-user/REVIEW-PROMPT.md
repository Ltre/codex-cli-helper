# 交给服务器 Agent 的校验提示词

请只读校验同目录的 `create-gateway-user.sh`、`delete-gateway-user.sh` 和 `README.md`。本次只校验，不执行或 source 脚本，不修改服务器，不安装检查工具。

最新用户要求：同一个专用低权限 `codex-web-gateway` 账号必须能 SSH 登录、在自己有权限的目录部署并运行项目。因此新版要有 HOME、/bin/bash 和交互设置的密码；旧版 nologin 目标已被用户明确替换。不要再以“禁止登录／没有HOME”作为通过标准，也不要另建部署账号。

创建目的：运行统一 Codex CLI Web Monitor Gateway，提供 Web 登录、绑定、前端及受限请求转发；各业务用户的 Worker／CLI 身份保持独立。给 Gateway 登录能力不代表授予 sudo、创建 Linux 用户权限或读取其他用户 HOME／认证数据。

请在实际 Linux 服务器检查：

1. 分别运行 `sh -n create-gateway-user.sh` 和 `sh -n delete-gateway-user.sh`；核对 /bin/sh、/bin/bash 与账号管理参数支持。已有 ShellCheck 可用，不安装软件。
2. 新建是否为普通非 root 账号、独立主组、无附加组，HOME=/home/codex-web-gateway、权限0700、Shell=/bin/bash；密码是否只用 passwd 交互设置，未写入代码／参数／输出。脚本不修改现有 SSH 策略，不据此声称已经实测 SSH 成功。
3. 已有账号、同名组、已有HOME／符号链接时，是否跳过或停止，避免覆盖旧数据。新建过程中密码设置失败会留下尚未配置好密码的账号，应如实说明，不擅自删除。
4. 删除是否只针对固定 Gateway 账号及空同名组；不得使用 userdel -r/-f、rm、强杀进程、递归删除，不能误删其他用户／系统文件。账号在使用时应停止。删除会保留HOME和其他数据，新建遇到旧HOME时应停止。
5. 不自动安装运行时、启动产品、创建系统服务或修改业务账号。未来发布在该账号可写目录内进行，涉及系统管理的操作按实际需要另外安排，不扩大本次任务。

输出实际命令与结果、是否可执行；如有问题给出行号、触发条件和最小修正。不把静态检查当作真实创建／删除／SSH／产品部署已通过。旧版 QWEN 报告不覆盖新版。

校验阶段不自动执行修复或账号操作；报告不包含密码、密钥、Token、SSH 连接信息或认证文件内容。
