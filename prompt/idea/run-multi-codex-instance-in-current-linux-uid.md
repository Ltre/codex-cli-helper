# 同一 Linux UID 下运行不同 OpenAI 账号的 Codex 实例

## 核实结论与范围

独立`CODEX_HOME`可分开本地状态，但“各设一个目录就一定互不干扰”过于绝对。官方说明配置、文件式认证、历史、日志等位于Codex home；认证也可能使用系统钥匙串，SQLite还可指定独立目录。[状态位置](https://learn.chatgpt.com/docs/config-file/config-advanced)、[认证存储](https://learn.chatgpt.com/docs/auth)、[SQLite配置](https://learn.chatgpt.com/docs/config-file/config-reference)

2026-12-05实测：Windows Codex0.171.0-alpha.13.2在两个临时home中，使用公开假API key并行执行本地`login --with-api-key`，分别落盘到自己的auth.json；退出A后B保持不变。未调用模型、未使用真实凭据。这个结果只证明该版本的文件式凭据分离，不代表Linux双ChatGPT账号、自动续期和真实会话都已验收。可重复脚本见[测试入口](../../test/deploy/codex-homes.py)。

先前仅在 Deploy 的默认路径中未发现 CLI。后续在目标 VPS 确认了 UID 1000 的现有 Codex 进程，其 App Server daemon 路径标明 `0.174.0`。项目的同版本 CLI 另已在空白 HOME 中完成原生协议检查。真实 Linux 同 UID 双账号登录、认证续期及并行会话仍待验证。用户已将此项作为第 6 条[技术考察](../routemap/change-requests/20261205-同一Linux用户运行多个Codex实例考察.md)保存，暂不实现。

## 避免误串用的条件

- 每实例使用不同且真实独立的`CODEX_HOME`，不能通过符号链接指向同一位置。
- 明确采用`cli_auth_credentials_store="file"`，并分别由本人登录；不要复制正在刷新的真实凭据作测试，不把auth.json发给Agent、聊天或仓库。使用keyring/auto时应先核实该版本的凭据命名规则，不能直接套用文件式结论。
- 若使用`CODEX_SQLITE_HOME`或`sqlite_home`，也给每实例独立目录，避免全局环境变量把不同home的索引指向同一数据库。[官方独立任务说明](https://learn.chatgpt.com/docs/environments/network-file-systems)
- 工作目录、项目级`.codex`配置、Git工作树和实际代码文件可由多个实例共同访问；独立home不会自动分开这些内容。同UID的进程也没有彼此防读写的Linux权限边界，不能把它描述成不同Linux用户之间的安全隔离。
- CLI/IDE/桌面应用、环境变量和共享终端必须明确使用哪个home；不能只改一个实例的启动命令，就假定其他客户端也切换到了相同实例。

## 第二实例的命令示例

以下仅为按条件手动验证的示例，不代表目标VPS已完成该验证：

```sh
mkdir -p "$HOME/.codex-account2/sqlite"
chmod 700 "$HOME/.codex-account2" "$HOME/.codex-account2/sqlite"
CODEX_HOME="$HOME/.codex-account2" CODEX_SQLITE_HOME="$HOME/.codex-account2/sqlite" codex -c 'cli_auth_credentials_store="file"'
```

第二个终端使用另一个home和SQLite目录，分别完成本人登录后验证账号、会话、重启和续期。命令前的单次环境赋值只作用于目标进程，不在共享shell中全局export来回切换。Codex是否支持该SQLite环境变量及受管认证政策，以实际CLI版本为准。

删除某个home只会删除那里的文件，不等于清除系统钥匙串、外置SQLite/日志或项目目录中的全部数据；不能再把它写成完整账号清理方式。
