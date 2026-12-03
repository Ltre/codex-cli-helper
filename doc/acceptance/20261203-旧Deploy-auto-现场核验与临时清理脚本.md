# 旧Deploy现场核验与临时清理脚本

- 记录：2026-12-03 08:31:21 +08:00，Asia/Singapore真实时钟；远端观察2026-12-03 08:20:09 +08:00。用户发送时间未提供。
- 来源：本Agent按用户明确指令使用现有私有SSH以Deploy只读登录；本次没有root执行或清理。工具不打印连接信息/密码/密钥；未读认证文件、历史或客户会话正文。
- 本地HEAD b5e1b9dc6ea640c8b8bad3ed29f73b83483f9875，dev/2612-s1-TRY；存在前次未提交工作及用户prompt/prompt-261201.md修改，全部保留，统计按本次字节基准，不与HEAD整包混算。
- 关联：Deploy准备/清理，非新产品轮；产品仍0/3、0/68。当前用户要求先清旧账号，再重建，不再把就地补权当默认顺序。

## 现场事实

| 检查 | 实际结果 |
| --- | --- |
| SSH身份 | UID/GID1002/1002，Bash、固定HOME，组仅1002 |
| HOME | 1002:1002/0700；顶层.bash_history/.bash_logout/.bashrc/.cache/.npm/.profile，只列名称未读内容 |
| 发布目录 | 1002:1002/0755，含.review/dist/node_modules/package-lock.json/package.json/runtime |
| 辅助程序 | root:root0755目录，只有2997字节旧create-user，root:root0700；低权限不可读取属正常限制 |
| sudo | 旧三条Gateway start/stop/restart及无参数create-user；manage-services查询不获授权，实际文件不存在。根sudo文件258字节，root:root0440，内容不可读；临时脚本由root执行时再核已知旧规则 |
| 业务状态 | Gateway/manager相关查询not-found，Worker模板查询未获有效状态（不冒称已加载）；/etc和/var/lib项目目录不存在 |
| 其他残留 | 邮箱/linger/备份目录不存在；/run/user/1002存在，为本次登录创建的正常用户运行目录 |
| 进程 | 本次Deploy登录有systemd用户管理器/sd-pam/sshd/检查Python；另有UID1000 Node，其cwd对Deploy不可读，不读取/终止它 |

证据：[脱敏原始观察和语法结果](../../test/evidence/20261203/deploy-preparation/old-deploy-live-inspection.json)。私有连接仍只引用.local/remote-test/ssh-connection.json。

## 临时脚本与实际验证

提供单文件tool/create-deploy-user/delete-old-deploy-user.sh；无参数预检，--apply需独立root终端。限定旧UID/GID1002、固定HOME、旧2997字节helper/已知旧政策和路径；若出现新版入口、部署配置、挂载或归属变化就停止。先关闭旧登录、只停UID1002用户管理/运行目录，核对进程清空，绝不杀其他UID；其他进程正用发布目录则停止。清理旧身份/权限/辅助文件，永久删除旧HOME/发布目录，不留备份，Gateway和客户目录不在删除范围。

递归删除仅两个写死路径，先核canonical path/非链接/属主/root父目录和挂载，GNU rm使用one-file-system/preserve-root保护，不接受用户路径。成功前验证账户/组及原路径/运行目录都已消失；失败不会提示可创建新账号，支持未复用UID情况下重试残留。

目标机/bin/sh -n通过标准输入解析最终文件：PASS，退出0，无诊断；文件未上传、没有source/执行，账号删除/组删除/目录清理/root行为均NOT_RUN，人工确认待用户执行。最终SHA与证据一致。旧sudo静态对照git show c311ad7版本，匹配已知旧规则，实际root文件内容仍由临时脚本执行前确认。

本地全局git diff --check被用户已有prompt/prompt-261201.md第1526行尾空白阻断，该文件未修改；只对本次文件做diff检查，不擅自清理用户改动。

下一步：用户复制这个单文件，在发布目录外的独立root终端运行--apply；看到清除完成后再创建新Deploy、检查账号。没有替用户执行删除。先前SSH仅检查并已关闭，无Agent业务进程/端口待接管。


## 2026-12-03 21:05:38 +08:00｜用户预检反馈（manual来源）

原始执行/发送时间未提供，按本次首次记录时刻归档。用户报告执行者为root提示符，未提供退出码/脚本SHA；不冒称Agent独立复现。

原始反馈：

```text
# sh delete-old-deploy-user.sh
将清除旧Deploy UID/GID1002、旧sudo、旧create-user、整个旧HOME和发布目录（含runtime/node_modules/dist/.review）；不保留备份。
不删除Gateway、客户账号/数据，不碰UID1000的Node进程。
预检结束，无修改；确认要删除时用--apply。

能不能执行
```

结论：预检输出与当前源码无参数分支一致，可执行--apply进入清理；真实删除/root后置检查仍NOT_RUN，不能把预检当清除完成。独立root终端、发布目录外执行；永久删除旧HOME/发布目录无备份，成功提示后才重建。Agent仅核对本地源码/Git，没有SSH或执行删除。


## 2026-12-03 21:33:44 +08:00｜用户实际清理成功（manual来源）与旧连接复核

原始执行/反馈时间未提供；用户未提供脚本SHA和退出码，保留原始输出，不伪称Agent执行Root清理。

```text
# sh delete-old-deploy-user.sh --apply
将清除旧Deploy UID/GID1002、旧sudo、旧create-user、整个旧HOME和发布目录（含runtime/node_modules/dist/.review）；不保留备份。
不删除Gateway、客户账号/数据，不碰UID1000的Node进程。
旧Deploy账号、组、授权、helper、HOME及发布目录已清除；现在才可重新创建Deploy。

看看怎样了
```

按当前脚本，该成功行位于账号/组/原路径及运行目录全部后置检查之后，可将已知旧账号清理记为用户报告PASS；目录结果依用户输出，未独立以root复查。Agent用旧私有Deploy连接只读复核，认证阶段返回AuthenticationException，未建立可运行命令的会话；这支持旧凭据失效，但认证失败单独不能证明所有文件已删，不将其扩大成独立全盘清理验收。详[脱敏认证检查](../../test/evidence/20261203/deploy-preparation/old-deploy-deleted-auth-check.json)。

下一步由用户同步最新版create/manage两个文件，root创建新账号，再验证；本Agent未创建/部署，也不再运行旧临时删除脚本。产品0/68不变，Gateway/其他客户运行健康未独立复查，不凭此声明完整隔离通过。
