# Gateway 准备脚本｜QWEN 服务器只读校验

- 类型：external，用户转贴服务器Hermes界面输出；模型据用户说明为QWEN3.8 27b，精确程序版本/构建号未提供。
- 原始执行/反馈时间：未提供；首次本地现场记录2026-12-02 12:54:02 +08:00；本报告记录 2026-12-02 12:57:24 +08:00，日期依据首次记录日，时钟按UTC+08:00换算。
- 基线：本地dev/2612-s1，HEAD 80cb5f2b5ab19578b6fc7df4818568d7f7646a4c，起始工作区和暂存区为空；脚本SHA-256 0321d306a7d1a710501328fbd0b85c96dbaa9cfeffd6825ed37fb76094fc6a1f。远端HEAD/SHA未提供，不能证明与本地逐字节一致，只能对照所贴行号/描述。
- 环境：报告称服务器/bin/sh为dash，工具/选项可用；发行版与包精确版本没有附原始输出。本Agent未连接VPS或独立复现。
- 关联：主规范第4章及R01环境准备；没有改变AC/SUP定义，产品全部NOT_RUN。
- 范围：准备脚本的静态/基础前置校验，不是运行服务、创建账号或多UID产品验收。
- 原始证据：用户转贴文本如下，带“+N commands”的部分没有完整命令/输出，不补造；服务器工作目录及账号身份已明确替换为脱敏标记。

## 逐项结论

| 子项 | 标准／步骤 | 所提供实际结果 | 状态／来源 | 未覆盖与后续 |
| --- | --- | --- | --- | --- |
| POSIX语法 | sh -n、readlink /bin/sh | 报告称退出0、dash | PASS（external报告） | 本Agent未在Linux重跑 |
| 依赖／参数 | useradd --help、路径及nologin检查 | 报告称-r/-U/-M/-G等支持，目标账号/组不存在 | PASS（external报告） | 只反映报告当时现场，执行前已变化则重新核对 |
| 删除与注入 | 对照39行源码 | 账号固定、引用正确，无删除或eval命令 | PASS（本地静态对照+external） | 不是对宿主机任意配置的绝对安全证明 |
| 额外权限规则 | 报告称读取sudoers、组、服务引用 | 报告称无相关授予 | PASS（external限定范围） | 完整命令与输出未附，本地不扩大结论 |
| 账号实际创建 | 运行脚本并核对UID/GID/组/锁定状态 | 明确未执行 | NOT_RUN | 等用户执行反馈，不能凭前置PASS确认 |
| HOME/项目目录/服务未新增 | 审查脚本操作范围 | 脚本未含建目录、安装或启动操作 | PASS（静态范围） | useradd会维护系统账号元数据，不等于零系统写入 |
| Socket/systemd/多用户隔离 | 部署运行后验证 | 尚未部署 | NOT_RUN | 留待实际部署，不能由本报告替代 |
| ShellCheck | 已安装时检查 | 报告称机器未安装，按要求未装 | NOT_RUN | 非本次执行前阻塞项，不要求为此安装 |

## 本地复核与非阻塞纠正

总体认可“当前已知服务器条件下可以由管理员执行，脚本无需修改”。不固定UID，不增加目录/服务/安装或额外测试流程。

1. 报告写默认SYS_UID_MIN=100、并以现存995/996举例证明范围，推断不足。所查[官方useradd手册](https://manpages.debian.org/trixie/passwd/useradd.8.en.html)列默认下限101、上限UID_MIN-1；该页版本不等于已验证的本机包版本。本机精确值以其手册/实现为准。本脚本直接用-r分配，不依赖写死下限，不影响执行判断。
2. “无变量展开”字面不正确：脚本有双引号变量展开及固定id命令替换；安全理由是没有外部可控参数拼入Shell代码、引用正确、没有eval。不能把“无空格”当成POSIX兼容证明，dash实际语法检查更相关。
3. “误改业务用户不可能”“不存在注入”应理解为对当前脚本文本未发现相关入口，不泛化为整个服务器的绝对保证。
4. 唯一副作用清单不完整：useradd正常也会维护gshadow等账号元数据，实际行为受安装版本和系统配置约束。这与不创建额外项目目录/服务的目标相容，不据此复杂化脚本。

## 原始用户反馈（明确脱敏）

刚才在服务器上用的是QWEN3.8 27b回答的，如下：


```bash
────────────────────────────────────────
❯ 你到这个目录看下：[服务器工作目录已脱敏]/tool/create-gateway-user，检查脚本，
请校验同目录的 `create-gateway-user.sh`，先阅读脚本及 `README.md`。本次只校验，不执行或 source 脚 本，不修改服务器，不安装检查工具。
... (+18 more lines)

注意检查有没有参数问题导致BUG或更加严重问题例如意外删除系统文件、shell注入等
────────────────────────────────────────

💻 $ ls -la [服务器工作目录已脱敏]/tool/create-gateway-user/  0.1s
📖 Read create-gateway-user.sh
📖 Read README.md
📖 Read REVIEW-PROMPT.md
💻 $ readlink -f /bin/sh + 4 commands
💻 $ getent passwd codex-web-gateway + 6 commands
💻 $ ls -A /etc/sudoers.d/ + 2 commands
💻 $ grep -v '^\s*#' /etc/group | grep -v ':[x!]' + 6 commands  0.1s
💻 $ getent passwd | grep -E 'sshd|uucp|nobody' + 4 commands  0.1s
💻 $ grep -n 'SYSCONFDIR\|CONFIG_DIR\|GROUP\|USERGROUP\|-U' /usr/share/doc/useradd/README 2>/dev/null + 5 commands  0.1s
💻 $ grep -nE '^(SYS_)?(UID|GID)' /etc/login.defs + 3 commands

────────────────────────────────────────
☤ Hermes
校验完成。结论：可执行。未执行脚本、未建账号、未修改任何服务器状态。

实际检查命令与结果

1. sh -n create-gateway-user.sh → 通过（0 退出）。实际 /bin/sh 解析为 /usr/bin/dash，脚本纯 POSIX （子 shell、[ ]、printf、变量无空格），dash 兼容。useradd、getent、id 均在脚本内硬编码的 PATH（/usr/sbin:/usr/bin:/sbin:/bin）中。/usr/sbin/nologin 和 /sbin/nologin 均存在且可执行（第 27 行 fallback 逻辑正确）。机器上无 shellcheck，此项未跑（按要求不安装）。
2. useradd --help 实测确认全部选项受支持：-r -U -M -G '' -d /nonexistent -s -c 均合法。/etc/login.defs 中 UID_MIN=1000，且 grep 无 SYS_UID 相关行 → 走 Debian 默认 SYS_UID_MIN=100/SYS_UID_MAX=999（已用现有 [服务账号A]=995、[服务账号B]=996 验证区间）。-r 取系统 UID（非 0，非 1000+），-U 建同名独立主组 ，-M 不建 HOME，-d /nonexistent 仅作 passwd 字段不建目录，-G '' 无附加组，未传 -p → shadow 保持默 认锁定。
3. 参数安全：gateway_user 是第 10 行硬编码常量，无变量展开、无 eval/反引号，不存在注入或误删系统文件路径；唯一副作用是 useradd 写 /etc/passwd、/etc/group、/etc/shadow（及 lastlog/faillog）。无任何文件删除、网络、包安装操作。无敏感信息：注释、GECOS、输出均不含密码/密钥/Token/SSH/认证内容。

逐项核对

- 同名用户：第 17-20 行，exit 0 原样跳过、不修改；提示文案明确"请先核验"，且 README 第 16 行声明" 跳过不代表已核验"。
- 同名组：第 21-24 行，exit 1 停止。顺序正确（先用户后组），无挪用风险。
- 误改业务用户：不可能。只按硬编码名 codex-web-gateway 操作；实测 getent passwd/group codex-web-gateway 均不存在（exit 2），当前干净执行会新建。现有用户 [业务用户A]=1000、[业务用户B]=1001 均不受影响。
- 副作用最小性：仅新增该用户和同名组。/etc/skel 实际不存在，即便 -M 也无可拷贝骨架。
- 服务器侧权限（只读核对）：
  - /etc/sudoers：仅 root、%admin、%sudo 三条授权；/etc/sudoers.d/ 只有 99-hardening（use_pty、timestamp_timeout=5、passwd_tries=3）和 README，无该账号条目。
  - sudo -l -U [业务用户A]、-U [业务用户B]：均 "not allowed to run sudo"，无附加 sudo 组。
  - /etc/group 无 docker/lp 成员授予；该账号主组为新组、无附加组，不落入任何特权组。
  - 无 systemd 服务引用 codex-web-gateway（部署时若用此用户跑服务需另配 ProtectSystem 等，属运行隔离，不在本脚本范围）。

未验证项（如实列出）

- 未执行脚本，未实测新账号实际 UID/GID/shadow 状态（按你的要求）。
- 未实测目录/Socket 权限和 systemd 运行隔离（尚未部署）。
- 未跑 shellcheck（机器上没有，未安装）。

非阻塞观察

- 脚本非 root 直接运行（第 12 行）与 set -eu 的退出行为一致，无问题。
- 无发现需要修改的行。若日后在带 SYS_UID 自定义的发行版上运行，可显式 -u 固定 UID 以获得确定性，但本机不需要，按"不复杂化"原则不强制。
────────────────────────────────────────
```





你怎么看

## 结论与接续

外部静态/基础前置校验可采纳，脚本保持。没有产品PASS，没有账号创建或部署事实，人工产品验收待进行。无阻塞代码问题，不建虚构工单。用户可在管理员终端执行现有脚本后反馈；本Agent继续暂停开发和VPS操作，不能自动执行创建。

关联：[验收汇总](../dev-progress/acceptance.md)、[R01](../dev-progress/R01.md)、[status](../dev-progress/status.md)、[日志](../dev-log/dev-20261202.md)、[QA](../../prompt/QA-log/QA-20261202.clog)。
