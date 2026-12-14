# SSH 发布与全新 VPS 初始化核查

- 核查日期为 2026-12-13（Asia/Singapore）。依据为仓库源码、历史回执及本地核查命令。测试身份为 Windows 本机普通开发用户。
- 基线为 `dev/2612-s2-SERVERTRY`、`e5ec255a113da119e915a2ebefb74af9e267e2a5` 加起始工作区差异。原有的服务工具发布清单保留。
- 范围包括 SSH 发布、root 一次性初始化、辅助程序回执和新机顺序。服务器登录、root 安装、服务切换、生产发布及真实新 VPS 验收均未执行。本次未使用客户凭据、状态库或 HOME。
- 执行手册为[全新 VPS 首次部署清单](../r01-build-and-deploy.md#全新-vps-首次部署清单)。现有 R01 主验收记录继续按原证据计数。

| 核查项 | 结果 | 依据或限制 |
| --- | --- | --- |
| SSH 发布目录与当前构建适配 | PASS（静态） | 明确的发布清单包含 Web 和服务端构建、依赖锁、桌面 EXE 与管理工具。生产依赖使用项目私有 Node 22 和 npm。PowerShell 解析通过。 |
| root 初装入口及历史补丁归并 | PASS（静态） | `tool/create-deploy-user/create-deploy-user.sh` 安装 `create-user`、`manage-services`、`manage-customers`。当前 `manage-customers.py` 的 SHA-256 与末次安装回执完全相同（`8f0262d2aa2498c756504448680e89ee48253437c8362c2dfdb7d7e08748eb9d`）。`manage-services.sh` 保有 sudo 判定、Worker HOME 隔离、桌面禁执行以及进程管理入口。 |
| 辅助程序不齐仍可发布 | FAIL → PASS（夹具） | 原流程仅检查 `manage-services`。新增三份安装文件的路径及元数据检查、两个受限 sudo 政策检查，发生在安装依赖和停服务前。 |
| 首台服务器没有 EXE 仍显示发布成功 | FAIL → PASS（夹具） | 原流程允许不附 EXE 且服务器无可沿用版本。现在首次完整发布缺 EXE 会提前中止，后续可复用已有 EXE。服务包装文件缺失也提前报错。 |
| 首次服务准备与日常更新 | PASS（夹具） | 缺少定义时要求 `prepare`，模板相同跳过 `prepare`，解析错误拒绝发布。 |
| POSIX 服务文件真实权限位 | NOT_RUN | 现有测试在 Windows 跳过这一项。新增辅助程序预检测试用临时目录和模拟的属主、权限、sudo。 |
| 实际全新 VPS 整套初始化及上线 | NOT_RUN | 没有本次新机环境。编译产物、账号、目录和 systemd 工具从仓库和历史记录核对。 |

## 执行及复验

- Git Bash 执行两份 sh 脚本的 POSIX 语法检查，以及 `manage-services.sh` 的 Bash 语法检查。初次启动被 Windows 沙箱阻止，授权后通过。
- `node --test test/deploy/deployment-flow.mjs` 使用本机 Git Bash，结果 7 通过、1 跳过。夹具执行的是真实发布脚本中提取的预检函数。
- 用 Windows PowerShell Parser 解析 `deploy.ps1`，用 Python AST 和 SHA-256 校验客户辅助程序。通过。
- 新机实测按手册从 root 初始化开始，核对三份辅助程序、首次 `prepare`、双入口、TOTP、客户 Worker 和桌面下载。现场只读检查和安装操作由执行者按清单分别记录。
