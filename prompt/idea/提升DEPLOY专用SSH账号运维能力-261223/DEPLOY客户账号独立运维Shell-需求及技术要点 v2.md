# DEPLOY 客户账号独立运维 Shell — 需求及技术要点

## 一、目标与最终方案

允许 Codex 通过 SSH 登录现有 DEPLOY 专用账号后，免密进入后台实际创建的客户 Linux 账号（`codex-user-XXXXX`），自主排查该账号权限范围内的问题，日常不需要管理员临时授权。

采用 **独立运维服务 + systemd Socket Activation + Unix Domain Socket + PTY/EXEC**，不依赖 Gateway、客户 Worker、App Server 或 Codex 登录态。不增加 DEPLOY 的其他权限。

Q.md 中的 PAM 免密 su、SSH 公钥登录、sudo 授权、复用业务 Worker 的 Shell 接口及为此新增 Worker 保活机制，均不属于本次实施范围。

## 二、组件与使用方式

| 组件 | 最终名称 |
| --- | --- |
| CLI 客户端 | `codexch-customer-shell` |
| 服务端守护程序 | `codexch-customer-shelld` |
| systemd Socket 模板 | `codexch-customer-shelld@.socket` |
| systemd 服务模板 | `codexch-customer-shelld@.service` |
| Unix Socket 目录 | `/run/codexch-customer-shelld/` |

采用 Python 实现客户端与守护程序，沿用项目现有 Python 辅助程序的技术栈和部署方式。所有客户共用一套程序和模板，优先仅使用 Python 标准库，不依赖客户虚拟环境或业务运行时。

- 兼容各部署机器实际安装的系统 Python 3 版本；开发前核对现有辅助程序的兼容范围及各目标机器的解释器版本，避免使用不兼容语法或 API。
- 安装/升级时检测并验证可用的系统 Python 解释器，使用经确认的绝对路径启动程序；不依赖 PATH 或客户环境，不擅自升级、替换系统 Python。实际版本不满足要求时明确报告，不静默失败。

```bash
# PTY 交互式 Shell
codexch-customer-shell codex-user-00001

# EXEC 非交互式命令执行
codexch-customer-shell codex-user-00001 -- whoami
codexch-customer-shell codex-user-00001 -- bash -lc 'id; pwd; codex --version'
```

- PTY：真实客户 Shell，支持交互程序、终端尺寸同步、Ctrl+C、EOF、退出及终端状态恢复。
- EXEC：直接传递命令参数，独立返回 stdout、stderr、退出码，支持超时、信号及断开连接后的进程清理。
- 两种模式均使用目标客户实际 UID/GID、正常用户环境与 HOME，不继承 DEPLOY 的身份、凭据或环境变量；不依赖模拟终端文本解析。

## 三、启动及生命周期

- 由 systemd 系统服务管理每个已授权客户的独立 Socket；建议采用 Accept=no，将监听描述符交给该客户对应的守护程序，由程序接受连接。目标账号由受信任的实例配置固定，不由客户端请求任意指定服务执行身份。
- 守护程序以对应客户普通用户身份运行，绝不以 root 运行；支持按需启动、空闲退出、故障恢复及并发连接。退出不影响 Socket 继续监听，也不影响客户业务进程。
- 首次部署及历史客户升级：通过现有高权限初始化/升级机制安装程序、模板及运行目录，并按后台实际客户账号记录补录授权，支持幂等执行。
- 新建客户：自动启用对应 Socket；删除客户：撤销入口、停止对应服务和运维会话，防止账号名或 UID 重用继承授权。服务器重启后自动恢复监听。
- 配置、可执行文件及运行目录由 root 管理；业务升级不得使独立运维通道依赖业务组件启动。普通 DEPLOY 日常排查不需要手动启动或重新授权。

## 四、安全边界

- 仅允许现有 DEPLOY 专用账号连接；通过受保护的 Unix Socket 文件权限及内核 `SO_PEERCRED` 校验连接者 UID，拒绝其他用户。不得信任客户端自报身份。
- 仅允许后台实际管理且已授权的客户 Linux 账号；不能只凭用户名通配符授权。授权配置绑定账号身份，并在删除、重建时校验。
- 不开放 TCP 端口、Web API 或客户可调用的运维入口；禁止 DEPLOY 修改运维程序、服务配置、授权记录及 Socket 父目录。
- 禁止修改 PAM、sudoers、SSH 配置、客户密码及 HOME 权限；不增加 DEPLOY 的 sudo、root 或通用 systemd 管理权限，不为客户增加额外系统权限。
- 记录运维连接、来源 UID、目标账号、时间和退出状态；日志不得记录密码、令牌或无必要的命令输出。限制异常连接及资源消耗，防止影响业务。
- 该权限意味着 DEPLOY（及其运行的 Codex）可操作客户账号本身能够访问的数据和进程；必须遵循授权排查范围，不扩展为通用系统管理能力。

## 五、验收与实施约束

1. 新旧客户均可免密使用 PTY/EXEC；核实 UID/GID、HOME、退出码、信号等行为。
2. Gateway、Worker、App Server 全部停止时仍可进入客户账号；守护程序退出后可再次按需启动，服务器重启后入口恢复。
3. 未授权调用者、非客户账号、伪造目标、已删除账号均被拒绝；确认 root、sudo、其他账号权限没有新增。
4. 创建、升级、删除及重复安装均正确维护授权；运维连接退出或超时不误杀业务进程。
5. 实际核对当前项目客户创建/删除、历史迁移、部署脚本及权限管理机制，再决定接入位置；不擅自扩大改造范围，不开发前台功能或修改 Codex 原生回显。遵守 AGENTS.md，完成自动化及真实 Linux/systemd 验证，并覆盖目标机器实际 Python 版本。

参考： [systemd.socket](https://www.freedesktop.org/software/systemd/man/latest/systemd.socket.html)、[systemd.exec](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)。

说明：上述为 Q.md 的最终方案及必要安全约束，具体项目接入位置和部署版本尚需核实。
