# Deploy账号｜创建反馈及目录权限观察

- 类型：manual，执行/反馈来源为用户终端观察；整理者Codex。用户未提供工具版本、安装源码SHA或完整创建命令输出，本Agent未独立复现。
- 实际创建/观察时间未提供时区；ls显示Dec 2 13:55～14:00，仅保留原文，不推断为Asia/Singapore。首次记录2026-12-02 22:10:07 +08:00，本记录更新2026-12-02 22:13:26 +08:00。
- 本地代码基线：b9cb86c8cf01f99b77e67465f13842745de6c2e4，dev/2612-s1-TRY；起始工作区/暂存区为空。本地版本不能自动等同服务器版本；文件大小2997不能代替SHA核对。
- 范围：Deploy账号准备的元数据观察及后续只读检查；关联R01环境前置/AC-21.1-09～14，不增加产品PASS，0/3、0/68及15项补充未执行。
- 新工具：tool/create-deploy-user/check-deploy-user.sh；脚本未在Linux/目标VPS执行。只做本地Node v24.17.0文本核对，语法/系统调用行为尚待服务器验证。人工观察已收到，完整账号配置/有效sudo/发布验收待反馈。

## 用户原始反馈

codex-web-deploy用户看起来测试创建成功

以下是一些观察：
```
$ ll /opt/
total 4
drwxr-xr-x  4 root             root               58 Dec  2 13:55 ./
drwxr-xr-x 23 root             root             4096 Dec  2 12:03 ../
drwxr-xr-x  2 codex-web-deploy codex-web-deploy    6 Dec  2 13:55 codex-web-monitor/
drwxr-xr-x  2 root             root               25 Dec  2 13:56 codex-web-provision/
codex-web-deploy@localhost:/root/mydir/coding/github/Ltre/codex-cli-helper/tool/create-deploy-user$ cd /opt
codex-web-deploy@localhost:/opt$ ll
total 4
drwxr-xr-x  4 root             root               58 Dec  2 13:55 ./
drwxr-xr-x 23 root             root             4096 Dec  2 12:03 ../
drwxr-xr-x  2 codex-web-deploy codex-web-deploy    6 Dec  2 13:55 codex-web-monitor/
drwxr-xr-x  2 root             root               25 Dec  2 13:56 codex-web-provision/
codex-web-deploy@localhost:/opt$ cd codex-web-provision/
codex-web-deploy@localhost:/opt/codex-web-provision$ ll
total 4
drwxr-xr-x 2 root root   25 Dec  2 13:56 ./
drwxr-xr-x 4 root root   58 Dec  2 13:55 ../
-rwx------ 1 root root 2997 Dec  2 13:55 create-user*
codex-web-deploy@localhost:/opt/codex-web-provision$ cd ../codex-web-monitor/
codex-web-deploy@localhost:/opt/codex-web-monitor$ ll
total 0
drwxr-xr-x 2 codex-web-deploy codex-web-deploy  6 Dec  2 13:55 ./
drwxr-xr-x 4 root             root             58 Dec  2 13:55 ../
codex-web-deploy@localhost:~$ pwd
/home/codex-web-deploy
codex-web-deploy@localhost:~$ ll
total 16
drwx------ 3 codex-web-deploy codex-web-deploy   92 Dec  2 14:00 ./
drwxr-xr-x 6 root             root               73 Dec  2 13:55 ../
-rw------- 1 codex-web-deploy codex-web-deploy    5 Dec  2 14:00 .bash_history
-rw-r--r-- 1 codex-web-deploy codex-web-deploy  220 Mar 31  2024 .bash_logout
-rw-r--r-- 1 codex-web-deploy codex-web-deploy 3771 Mar 31  2024 .bashrc
drwx------ 2 codex-web-deploy codex-web-deploy   34 Dec  2 14:00 .cache/
-rw-r--r-- 1 codex-web-deploy codex-web-deploy  807 Mar 31  2024 .profile
```

你看看还有哪些检查可以验证该用户成功创建且配置正确的

[后续补充，原始发送时间未提供]
你给我脚本，我来核对执行

## 逐项整理

| 检查 | 预期 | 所提供结果/证据 | 状态及覆盖边界 |
| --- | --- | --- | --- |
| 发布目录 | /opt/codex-web-monitor，Deploy所有/0755 | ll显示codex-web-deploy:codex-web-deploy及drwxr-xr-x | PASS（仅用户元数据观察；未实际写文件/发布） |
| 辅助目录 | root:root/0755 | ll显示root root及drwxr-xr-x | PASS（仅用户元数据观察） |
| 辅助程序 | root:root/0700普通文件 | ll显示-rwx------及2997字节 | PASS（仅元数据；内容/版本及有效sudo NOT_RUN） |
| Deploy HOME | /home/codex-web-deploy，Deploy所有/0700 | pwd及ll符合 | PASS（仅用户目录观察；UID/登录认证未独立核对） |
| shell/UID/GID/附加组/密码/sudo/已有服务 | 由对应命令查询 | 本次无输出，不据提示符或ls用户名补造数值 | NOT_RUN；等待检查脚本反馈 |
| 实际SSH认证、发布、客户创建/绑定及隔离 | 真实正负向结果 | 用户未提供相应证据 | NOT_RUN；不由目录观察推导 |
| 删除脚本 | 安全删除/保留数据 | 没有执行反馈 | NOT_RUN；本次不要求测试删除 |

## 提供的只读检查工具

用户以Deploy身份在仓库根运行：

```sh
sh tool/create-deploy-user/check-deploy-user.sh
```

不要加sudo，脚本拒绝非Deploy/root调用及参数。检查UID/组、HOME、目录/文件元数据及可访问权限、自己密码状态、sudo授权样本与已有服务User；所有sudo均-n -l，只列权限，不执行其后目标。无helper实际调用、用户/文件创建删除或服务动作，无认证输入。目录-w只是权限判定，完整sudo清单仍需人工核对，不能代替真实功能/隔离测试。
退出0：所列检查全PASS；1：有FAIL；2：有SKIP。缺服务记SKIP不表示账号创建失败；权限查询认证受限则保留未知，不用失败查询宣称所有拒绝项PASS。系统账号钩子、helper私有内容/版本及服务特权配置仍按已有服务器REVIEW-PROMPT由root只读复核。
静态核对的helper预期大小为2997，SHA-256 d689a9d94595c1932d15dca1450e7c81f6def649cabbb3b65c696f2e188cf037；仅供root未来比对，不声称已读取服务器helper。新检查脚本SHA-256 44ebea32530dbb3dfe8ddc0f12616aa7a6eadbcb0ffb5da7aa43d2be5a269528。

## 实际本地核对与接续

只读Git分支/HEAD/status/index、git diff --check；Node读取实际checker核对LF/BOM、参数/身份前置、sudo只查询和无修改命令，并确认创建/删除脚本不变，退出0。没有运行Shell/WSL/Bash或VPS脚本。一次初稿检查正则误把依赖列表中的sudo识别成执行命令，修正核对表达式后通过；实际脚本没有因此被执行或扩大权限。
参数依据：[sudo -l与-n](https://manpages.debian.org/trixie/sudo/sudo.8.en.html)、[passwd -S](https://manpages.debian.org/trixie/passwd/passwd.1.en.html)。文档语义不代表目标版本/现场配置已验证。
后续第一步是用户审阅/运行只读checker并反馈；收到输出后追加本记录，保留旧观察和新证据各自来源/代码基线。无持续故障需创建工单，遇到真实失败再按反馈范围处理。产品暂停不因本次脚本交付解除。
关联：[当前检查点](../dev-progress/status.md)、[验收汇总](../dev-progress/acceptance.md)、[R01](../dev-progress/R01.md)、[日志](../dev-log/dev-20261202.md)、[QA](../../prompt/QA-log/QA-20261202.clog)、[运行说明](../../tool/create-deploy-user/README.md)。
