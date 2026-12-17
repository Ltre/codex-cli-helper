# 独立 SSH 配置及 VPS 源码发布验收

- 来源为用户 2026-12-17（Asia/Singapore）部署需求及同日更正。执行者为本地 Codex，记录于同日回归完成后。原始发送时刻未提供。 [变更记录](../../prompt/routemap/change-requests/20261217-增加独立SSH配置与VPS源码发布.md)
- 基线为 `dev/2612-s2-SERVERTRY`、`61a21b1053342195e7a9b3c18008191a379e0b4c` 和原有工作区改动，加本次发布工具差异。环境为 Windows、Node `22.23.5`、Windows PowerShell 5.1、Go `1.27.4`、原生 OpenSSH、Git Bash 和本机 SSH/SFTP 夹具。测试只使用虚构的线路、密码及临时主机密钥。

| 项目 | 操作与预期 | 实际 | 状态 |
| --- | --- | --- | --- |
| Windows profile 与手填配置 | `test/deploy/profile-options.ps1`，检查选择、手动输入、IPv6 和非默认端口、相对密钥路径、原生 SSH/SCP 参数 | 通过，带空格的主机密钥记录及私钥路径可用于配置 | PASS |
| Windows 密码发布 | 以 `CODEX_TEST_FULL_WINDOWS_DEPLOY=1` 执行 `node --test test/deploy/password-release.mjs`，拒绝错误主机密钥，使用正确密码通过真实 SSH/SFTP 协议上传，校验传输包哈希及远端命令失败返回 | 通过，错误主机密钥在发送密码前拦截，上传包包含本次线路的真实 EXE，配置及凭据未进包 | PASS |
| 共享部署阶段 | 设置 `CODEX_TEST_BASH` 后执行 `node --test test/deploy/deployment-flow.mjs`，检查 SSH 包 EXE、Linux 无 EXE 和复用已有 EXE、缺失 helper 和 sudo 不匹配 | Windows 夹具 8 项通过，POSIX 权限位实测项跳过 | PASS（夹具） |
| 构建与回归 | `node scripts/build.mjs`、`tsc --noEmit`、`vue-tsc --noEmit -p apps/web/tsconfig.json`、`node --import tsx --test --test-reporter dot test/*.test.ts` | Web、服务端与类型检查通过，允许本机连接后 Node 121 项通过 | PASS |
| 新 VPS 实机首次发布 | 由已初始化的 `codex-web-deploy` 从克隆源码运行 `sh deploy.sh`，核对正式 systemd 单元、两端口和跨 UID 权限 | 本机没有 WSL Linux 发行版。本次未访问新 VPS，Git Bash 只验证脚本语法及发布阶段夹具 | NOT_RUN |

人工验收待进行。本次未部署、未重开 SSH 隧道，未改动原有发布版本或分支、暂存区和提交。Windows 的首轮回归遇到旧 PowerShell 无法识别路径带空格的 SSH 选项及缺少 `Get-FileHash`，分别由显式 OpenSSH 配置文件和原有 SHA-256 算法接口解决。沙箱内首次全量测试出现两项失败，允许本机连接后全量通过。
