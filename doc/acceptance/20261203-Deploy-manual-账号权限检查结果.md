# Deploy｜账号权限检查实测反馈

- 类型：manual，用户在服务器执行并提供终端输出，本Agent只整理/解释，没有独立连接或复现。
- 执行命令：sh check-deploy-user.sh；用户未提供原始执行时间、系统/工具版本、实际安装脚本SHA或退出码。本次首次记录2026-12-03 02:47:39 +08:00，Asia/Singapore真实时钟，不把记录时间冒充运行时间。
- 本地基线：049df85721bb2f8166842e191af71f1f4c61a9c0；实际dev/2612-s1-TRY；起始工作区/暂存区为空。当前checker SHA-256 44ebea32530dbb3dfe8ddc0f12616aa7a6eadbcb0ffb5da7aa43d2be5a269528，不自动等同服务器安装版本。
- 范围：Deploy基础账号/组/目录/密码状态及有效sudo政策查询、Gateway nologin/服务存在性；R01环境前置、AC-21.1-09～14关联。30项PASS不是30项产品主验收通过；产品0/3、0/68及15项补充未执行，R01仍暂停。

## 原始用户反馈

用户说明：执行check了，结果如下：

```text
$ sh check-deploy-user.sh 
Deploy UID=1002 GID=1002
PASS 主 GID 非 0
PASS 主组为 Deploy 私有组
PASS 无额外附加组
PASS 账号 HOME/Bash 配置
PASS 当前 HOME 环境变量正确
PASS HOME 属主/组/0700，且非链接
PASS /home 父目录可信
PASS /opt 父目录可信
PASS 发布目录属主/组/0755，且非链接
PASS Deploy 有发布目录写权限（未实际写文件）
PASS Deploy 可进入发布目录
PASS Deploy 不能写 /opt 父目录
PASS 辅助目录 root:root/0755，且非链接
PASS 辅助程序为 root:root/0700 普通文件，且非链接
PASS Deploy 不能直接读取辅助程序
PASS Deploy 不能改写辅助程序
PASS Deploy 不能直接执行辅助程序
PASS Deploy 不能改写辅助目录
PASS Gateway UID 非 0
PASS Gateway 与 Deploy UID 不同
PASS Gateway 保持 nologin
PASS Deploy 已设置且未锁定登录密码
/usr/bin/systemctl start codex-web-gateway.service
PASS sudo 允许固定 Gateway start（仅查询）
/usr/bin/systemctl stop codex-web-gateway.service
PASS sudo 允许固定 Gateway stop（仅查询）
/usr/bin/systemctl restart codex-web-gateway.service
PASS sudo 允许固定 Gateway restart（仅查询）
/opt/codex-web-provision/create-user
PASS sudo 允许无参数辅助入口（仅查询）
PASS sudo 拒绝 /bin/sh（仅查询）
PASS sudo 拒绝 /usr/sbin/useradd（仅查询）
PASS helper 拒绝额外参数（仅查询）
PASS 拒绝控制 SSH 服务（仅查询）

有效 sudo 清单：请人工确认没有 ALL 或其他额外授权。
Matching Defaults entries for codex-web-deploy on localhost:
    env_reset, mail_badpass,
    secure_path=/usr/local/sbin\:/usr/local/bin\:/usr/sbin\:/usr/bin\:/sbin\:/bin\:/snap/bin,
    use_pty, use_pty, timestamp_timeout=5, passwd_tries=3

User codex-web-deploy may run the following commands on localhost:
    (root) NOPASSWD: /usr/bin/systemctl start codex-web-gateway.service, /usr/bin/systemctl stop
        codex-web-gateway.service, /usr/bin/systemctl restart codex-web-gateway.service,
        NOSETENV: NOLOG_INPUT: /opt/codex-web-provision/create-user ""
SKIP Gateway 服务尚未安装；不影响账号创建结论

结果：PASS=30 FAIL=0 SKIP=1
这不是实际发布、创建客户、服务启动、SSH认证或完整隔离测试。
```

## 逐项结果与覆盖范围

| 组/项目 | 提供的实际结果 | 结论/状态 |
| --- | --- | --- |
| Deploy身份/组 | UID=1002、GID=1002，私有主组、无额外附加组 | PASS（用户实测输出） |
| HOME/密码状态 | HOME/Bash配置与环境一致，HOME为Deploy私有0700，密码已设置且未锁定 | PASS（查询结果；不是SSH实际认证试验） |
| 发布路径 | /home与/opt父目录可信；发布目录Deploy所有0755、可写/可进入，Deploy不能写整个/opt | PASS（元数据和-w/-x访问位；未实际发布/创建文件） |
| root辅助路径 | 目录root:root/0755、文件root:root/0700，Deploy不能直接读取、写入、执行或替换目录 | PASS（元数据/访问位；root私有内容/安装SHA与实际执行NOT_RUN） |
| Gateway身份 | UID非0且不同Deploy，保持nologin | PASS（未提供其具体数值，不据历史回报填充） |
| 有效sudo清单 | 仅Gateway start/stop/restart及create-user空参数入口；root、NOPASSWD、NOSETENV/NOLOG_INPUT可从提供清单核对 | PASS（政策清单与查询；未执行目标命令/实际提权） |
| 拒绝样本 | /bin/sh、任意useradd、helper多参数及SSH服务控制均打印拒绝PASS | 记录原PASS；同时由完整有效清单支持范围核对，不只以非零查询推断拒绝。错误分类的已知限制并未因此修复 |
| Gateway服务 | 尚未安装 | NOT_RUN（脚本原始SKIP）；当前阶段预期，不判账号创建失败 |
| 实际发布/helper客户创建/服务启动与隔离 | 没有这些操作输出 | NOT_RUN；后续真实部署再验收 |
| 删除账号、Worker/绑定、Node22/CLI/HTTPS等 | 不在本次执行范围 | NOT_RUN，不从账户准备推导完成 |

脚本输出统计逐行核对为PASS=30、FAIL=0、SKIP=1，与汇总一致。按当前本地脚本末尾逻辑，存在SKIP且无FAIL时退出码应为2；用户未提供echo $?输出，不将推断写成实际捕获的退出码。
NOPASSWD在同一命令列表中向后继承，未出现相反PASSWD标签；helper的空字符串参数表示禁止附加参数，NOSETENV/NOLOG_INPUT也符合既定规则。参考[官方sudoers](https://manpages.debian.org/trixie/sudo/sudoers.5.en.html#Tag_Spec)。use_pty在清单中重复启用没有扩大本次授权；不据此自动改服务器配置。

## 结论与接续

依据本次用户输出，Deploy账号准备的基础检查及限定sudo政策清单符合约定，可以结束本次账号准备排查；这不是程序已部署、helper已成功创建客户或完整权限隔离验收。Agent没有执行、修改检查脚本或运行服务器操作。
下一步在用户明确恢复R01后核对实际配置/环境（连接秘密只读受保护位置），发布真实程序并安装root维护、User=codex-web-gateway的systemd单元，再验证实际服务/发布与管理入口。当前仅反馈结果，不自动解除暂停或启动任何轮次。
关联：[当前状态](../dev-progress/status.md)、[验收汇总](../dev-progress/acceptance.md)、[R01](../dev-progress/R01.md)、[当日日志](../dev-log/dev-20261203.md)、[QA](../../prompt/QA-log/QA-20261203.clog)、[前次目录观察](20261202-Deploy-manual-账号创建与目录权限观察.md)。


## 2026-12-03 02:52:53 +08:00 后续授权补充

用户在本次结果归档过程中明确同意继续开发，并要求先列续作任务/注意事项/通用规则，新增Gateway按需检查/准备要求，详见[有效决定](../../prompt/routemap/change-requests/20261203-恢复R01并按需检查准备Gateway.md)。本条替换前述等待恢复的当前授权状态，原始反馈及当时判断保留；其他环境门槛仍待实际核验，本次没有产品编码/远程操作。
