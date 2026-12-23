> 2026-12-05有效扩展：客户可在Web交互自己的CLI，Worker单独挂载该客户整个HOME并验证外层隔离。本文早期“Worker只读/CLI只在终端操作”和三业务子目录写范围已由[十项变更](../../prompt/routemap/change-requests/20261205-十项反馈修复与主体交互补齐.md)扩展；Gateway/Deploy身份、root辅助入口边界不变，详见[交互说明](codex-interaction.md)。

# 部署账号、进程与文件权限

> 当前有效约定：Deploy 负责发布，并可运行受限管理后端；Gateway 保持 nologin，运行客户业务入口；每位客户有自己的普通 Linux 用户和 Worker；不新增 codex-web-admin 账号。本文是部署/实现约束，实际准备与验收状态只看 doc/dev-progress/，不据本文宣称程序已部署。

准备 Deploy 账号及其受限权限时，Gateway、Worker、Node、业务服务和站点可在后续部署阶段再准备。账号准备和部署分阶段的决定见[历史变更记录](../../prompt/routemap/change-requests/20261203-账号准备与部署分阶段及测试端口.md)。

| Web 入口 | Gateway 在服务器上的监听地址 | SSH 测试隧道在个人电脑上的默认监听地址 |
| --- | --- | --- |
| 客户前台 | `127.0.0.1:3210` | `127.0.0.1:13577` |
| 管理后台 | `127.0.0.1:3211` | `127.0.0.1:24688` |

前后台各自的页面与 API 同源。通用部署固定服务器上的两个 Gateway 回环地址，对外站点入口和中转端口由运维根据目标服务器配置。可选的项目 Nginx 站点模板使用 `13577` 和 `24688` 作为站点监听端口，采用现有入口代理的服务器可直接对接 Gateway。详见[部署文档](../deploy/r01-build-and-deploy.md#服务器监听与对外接入)。

## 1. 账号与进程对应

| 名称／身份 | 登录与权限 | 运行什么 | 不做什么 |
| --- | --- | --- | --- |
| 服务器现有 root／管理员 | 只用于受信初始化、系统服务安装和修复 | 执行准备脚本；短时特权辅助程序以UID0执行 | 不以root运行整个Web程序、Gateway、Worker或Codex |
| codex-web-deploy | 普通UID、独立主组、Bash、HOME；不加入root/sudo等附加组，仅授予固定sudo命令 | SSH发布；用户已允许管理后端沿用此身份 | 不作为客户业务Gateway/Worker身份，不获得任意useradd或Shell权限 |
| codex-web-gateway | 非root系统账号、nologin、锁定密码、无HOME/额外sudo | 统一业务Gateway进程，认证、转发、全局状态 | 不SSH发布，不直接读取或写客户HOME，不改程序产物 |
| 各Web客户的普通Linux用户 | 独立UID、私有主组、Bash、HOME0700，无sudo/特权组/capabilities | 各自的Codex CLI，以及同UID的独立Worker进程 | 不访问其他客户HOME/会话，不调用管理员创建用户能力 |
| Web管理员／Web普通账号 | 应用数据库中的角色与账号，和Linux/ChatGPT认证独立 | 浏览器操作经认证/授权的Web功能 | 不是额外的Linux账号，不自动等于root或Deploy |

Worker与Codex CLI是两个独立进程。Worker负责该用户上传、网盘、回收站、会话只读监控；CLI仍由该用户在原终端操作，Web不启动/接管CLI。已有客户Linux账号可以继续绑定；辅助程序新增账号统一使用 codex-user- 前缀（如codex-user-alice），Web显示名/登录名可独立。

管理后端若使用Deploy身份，需经管理员Web权限校验才能调用创建流程；公开业务Gateway仍使用Gateway身份。管理后端调用root辅助程序完成Linux创建，返回UID/GID；Web账号与Worker的最终绑定、管理状态仍由Gateway维护其数据库，不让Deploy直接改Gateway私有数据库文件。Worker未配置或不健康时不能伪称绑定环境已就绪。

目标调用关系：Web管理员 → Gateway认证/授权 → Deploy身份的管理后端 → sudo固定root辅助程序 → 返回Linux账号/UID → Worker就绪检查 → Gateway保存Web绑定。此链路是实现要求，当前没有实际管理后端进程或已完成的绑定事务。

## 2. 目录、属主与是否需要root

| 位置 | 维护者／权限 | 写入／执行身份 | 是否需要root |
| --- | --- | --- | --- |
| /opt | root维护，Deploy不能任意写父目录 | 仅管理员新增项目根目录 | 初始化需要 |
| /opt/codex-web-monitor/ | Deploy:Deploy，目录0755；只放构建产物 | Deploy发布可写；Gateway/Worker只读和执行 | 首次由准备脚本设置，日常发布不需要 |
| /opt/codex-web-provision/ | root:root 0755，所有父目录不可被Deploy/客户改写 | 仅root维护辅助程序 | 安装/更新需要 |
| /opt/codex-web-provision/create-user | root:root 0700，非setuid文件 | 通过限定sudo临时以root执行；Deploy不能改文件 | 执行需要，Deploy只获该固定入口授权 |
| /opt/codex-web-provision/manage-services | root:root 0700，非setuid文件 | Deploy经零命令行参数入口请求固定项目操作，不能传入任意单元/路径/命令 | 特权程序一次由管理员安装，日常固定操作由Deploy调用 |
| /etc/sudoers.d/codex-web-deploy | root:root 0440 | 管理员准备脚本维护限定规则 | 需要 |
| /home/codex-web-deploy/ | Deploy私有HOME，创建时0700 | Deploy暂存/操作文件；后台无需使用这里保存客户数据 | 创建需要，自己日常使用不需要 |
| /home/客户Linux用户/ | 对应客户所有、0700 | 该客户CLI与各自受控业务目录 | 创建需要；客户正常使用不需要 |
| /etc/codex-web-monitor/ | root维护；各文件只向必需服务身份开放读取 | Gateway/Worker只读各自必需配置 | 初始化/修改需要 |
| /var/lib/codex-web-monitor/ | Gateway专用状态目录，目标0700 | Gateway写全局数据库/状态 | systemd初始化准备；Gateway日常写不需要root |
| /run/codex-web-monitor/内分配的IPC入口 | root管理受保护目录，systemd分配独立Socket及访问位 | Worker/管理进程使用继承FD；Gateway连接对应Socket，不让各客户改目录 | 初始化需要，后续按对应UID/ACL工作 |
| systemd单元/drop-in | root维护，不可由Deploy改写或从其可写目录替换 | 业务Gateway单元User=codex-web-gateway；Worker单元User=客户UID | 首次安装/定义修改需要 |

/opt/codex-web-monitor/内新发布目录/普通文件应分别可读执行/可读（如0755/0644）；运行数据和密码不放这里。目录0755只说明目录本身的访问位，不能代替对已有文件/ACL的检查。Deploy是受信发布维护者，不能把“Gateway只读代码”理解为能防御恶意发布者或root。

## 3. Web正常运行时写什么

表中“~”指该Web客户自己的普通Linux用户HOME，不指Gateway；不开放整个HOME。

| 进程 | 允许写的普通业务文件范围 | 用途 |
| --- | --- | --- |
| 客户Worker | ~/mydir/codex/upload/ | 上传、网盘管理；上传临时文件限定在该业务根内 |
| 同一Worker | ~/mydir/codex/trash/ | 回收站/恢复，恢复目标仍须在该用户upload根内 |
| 同一Worker | ~/.local/state/codex-web-monitor/ | 读取偏移、监控状态、回收站索引、必要元数据与受控临时区 |
| Gateway | /var/lib/codex-web-monitor/ | accounts.sqlite、SQLite WAL/SHM、管理/绑定状态和受控临时区 |

Gateway的全局运行数据由Gateway写；客户文件由对应Worker写。配置文件由管理员维护，Web可变管理状态进数据库，不通过Web任意修改/etc。日志默认写标准输出/错误进入journal，由系统日志服务落盘；不赋予任意/var/log写权限。

Worker对该用户Codex sessions只读，不读取/暴露auth.json、SSH密钥等认证资料；CLI本身按自己的权限/沙箱正常写会话和项目文件，不能把Worker只读要求套到CLI。项目预览只限管理员配置的只读根，不能因JSONL出现任意路径就开放访问。首版不建立跨客户shared目录。

## 4. 特权用户创建是单独的管理操作

管理员只需以root执行 tool/create-deploy-user/create-deploy-user.sh。它自动安装上述root辅助程序并校验sudoers，Deploy不必加入root组，也不需要操作者手写另一个程序。

Deploy新增的受限入口是：sudo -n /opt/codex-web-provision/create-user（不接受命令行参数）。管理后端关闭输入日志，通过标准输入两行传入“受管Linux用户名、初始Linux密码”，随后关闭stdin；不把密码拼入Shell/参数/文件/日志。sudoers只对该入口关闭输入记录并禁止SETENV，辅助程序也关闭xtrace。

辅助程序只创建新的 codex-user- 受管普通账号，限制姓名格式/长度、输入大小、固定/home、UID/GID不低于1000、Bash/独立组/无附加组、HOME0700。已有账号、组、HOME、额外输入或冲突直接拒绝；不提供修改已有账号、任意UID/GID/组、任意HOME/Shell、删除用户或任意命令功能。Linux初始密码与Web密码独立，使用chpasswd标准输入，不回显。成功仅返回账号及UID/GID；密码阶段失败可能已创建账号，需要管理端记录残留，不能盲目重试或自动删除数据。

此时root辅助程序会按系统账号工具规则维护/etc/passwd、shadow、group等账号元数据，并初始化新客户HOME。这是经过授权的短时管理写入，不是让正常Gateway或Worker随意写/etc或其他客户HOME。普通Web客户没有此入口。

当前已提供Linux账号创建、固定服务和Worker准备工具，产品也有初步管理接口/页面；真实客户创建、Worker健康、绑定事务及失败恢复仍须部署验收，不能把工具或原型完成说成Web自动创建/绑定已可用。Codex安装、ChatGPT登录及CLI启动仍由管理员/用户在原终端处理，不集中认证。

最新客户helper只负责Linux身份，返回workerPrepared=false，不能因此判定Linux创建失败或启用绑定。后续管理流程须另行调用固定Worker准备入口并检查健康，再保存绑定；现有manager原型仍需按此适配，当前任务不继续改产品程序。

## 5. 初始化与日常发布

1. 当前账号准备：管理员运行create-deploy-user.sh，只创建/复用Deploy、准备其HOME和发布目录、安装固定root入口与限定sudo。不要求Gateway存在，不查询/创建/修正Gateway或业务服务，也不要求构建、Node、Worker、TLS就绪。已有匹配Deploy保留UID/HOME/密码；root辅助源码和权限边界由管理员维护。
2. 用户实测账号通过并提供/确认登录后才部署：核验Gateway存在性、UID/GID/组、锁定/nologin、额外提权与目录边界；缺失才经受限prepare创建，符合保留，偏差才定向处理，未知用途冲突先核对。原Gateway脚本同名跳过不代表核验完成。
3. 产品就绪发布后，Deploy 调用 prepare 生成固定服务、配置、Socket 和状态目录，并检查 Node、构建产物和运行环境。Gateway 以前后台两个回环端口提供服务，各进程按约定以非 root 身份运行。对外站点及防火墙由服务器运维管理。
4. 日常Deploy登录后检查项目目录存在、非链接且可写；缺失/不可写则停止，由管理员重跑准备脚本修复，不给整个/opt开放写权限。
5. 发布/更新构建产物，确保运行身份可读取；成功后用限定start/stop/restart命令操作codex-web-gateway.service，核对服务身份/状态/应用响应。
6. 管理后端沿用Deploy身份，由固定管理Socket激活；客户创建成功后通过固定入口登记Worker，Worker健康检查真正就绪后才绑定。Deploy通过受限入口管理本项目Gateway、管理进程及已登记Worker，读项目状态/日志；不授予任意systemctl或全系统日志读取。

Gateway的系统级创建/修正使用root维护的准备步骤；Deploy既有限定sudo及codex-user-客户辅助入口不提供任意系统账号修改权限。最新用户决定见[恢复与按需检查准备要求](../../prompt/routemap/change-requests/20261203-恢复R01并按需检查准备Gateway.md)。

站点、HTTPS、实际服务/UID隔离检查均属部署阶段，账号准备期不执行。固定入口只处理限定域名/Nginx片段/证书，校验后重载，失败恢复；不改其他站点，不自动注册ACME或接受条款。请求为prepare、worker UID、start/stop/restart、status/logs、site/certificate/proxy/renew-cert 域名，均从标准输入送入，不接受任意命令/路径；双入口模板适配后才实测。

Deploy就地补权无需删除。delete是唯一删除实现，无参数预览、--apply执行；cleanup只是旧命令兼容，没有内部绕过参数。先检查passwd真实HOME、固定路径/归属/链接/完整sudo政策和活动Deploy进程，再将HOME/发布目录同文件系统原子归档到root私有备份后删身份/授权。只用于账号准备期；发现业务单元文件（含未加载实例）或部署配置时停止，不查询/启停服务，不声称检测任意手工业务进程或承担完整应用卸载。Gateway/客户身份及数据保留，不强杀、不递归删除。

本次补齐依据见[完整部署权限与清理决定](../../prompt/routemap/change-requests/20261203-补齐Deploy受限部署权限与安全清理.md)。原基础账号检查不能替代新增特权入口的实际安装/开通/服务/清理验证。

## 6. 进程隔离与验证门槛

Gateway/Worker需用文件接口授权、Linux UID/目录权限、systemd允许写路径、HOME隔离等共同落实上述白名单；仅创建账号或使用nologin不能证明不越界。Gateway状态可用StateDirectory=codex-web-monitor、StateDirectoryMode=0700在服务启动时准备。

若管理后端使用Deploy并通过sudo调用root辅助程序，它的服务沙箱必须单独设计：NoNewPrivileges会阻止sudo提权，继承的只读/etc或隐藏/home也会阻止账号创建。不能照抄Gateway/Worker模板、不能全局关闭隔离；需在实际管理服务上核对并完成权限正负向测试，再开放管理功能。

不同UID的服务不得复用同一个StateDirectory/RuntimeDirectory所有者配置，避免systemd自动改权；Gateway数据库状态目录不能交给Deploy管理进程管理。

临时文件应在明确受控的状态/业务目录中；PrivateTmp意味着独立可写临时区，不等于不写临时文件。只读挂载也不能替代Unix Socket ACL/服务端绑定鉴权。越权路径、链接/竞态、跨UID、输入注入、已有账号修改、额外sudo参数及密码泄漏都需要Linux/接口实测，失败即阻断对应功能，不以静态检查冒充通过。

参考：[主规范](../../prompt/idea/master/系统完整需求与技术规范-v1.0.md)、[sudoers](https://manpages.debian.org/trixie/sudo/sudoers.5.en.html)、[systemd执行环境](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)。当前实际状态仍以[进度](../dev-progress/status.md)与[验收](../dev-progress/acceptance.md)为准。


管理员后台单人仅TOTP、SSH环回扫码绑定和双入口Cookie/路由隔离按[构建部署与预览说明](../deploy/r01-build-and-deploy.md#ssh隧道与totp扫码)执行；转Linux源码工作区按[现场接续提示词](../linux-development-handoff.md)执行。当前进度仍只看doc/dev-progress。


## 当前客户交互与清理范围

客户Worker/CLI仍以该客户普通UID运行，自己的HOME/CODEX_HOME可读写，其他 HOME 由带显式模式与只读选项的 tmpfs 掩蔽，系统/程序产物只读、禁止提权且无有效capabilities。Native CLI需写自己的认证刷新、配置、会话/缓存/生成图及项目文件；Gateway不代写客户数据。Gateway全局账号/审计/会话数据库仍只在/var/lib/codex-web-monitor，由Gateway身份写；审计不存秘密。

/opt/codex-web-provision/manage-customers为root:root/0700，由既有manage-services零参数白名单内部调用，不增加Deploy任意sudo。待确认清理计划位于/opt/codex-web-provision/.customer-plans，root私有；不放发布产物或客户HOME。扫描与删除边界见tool/manage-customer-user/README.md。

未知残留、绑定、活跃非Worker进程或未覆盖文件系统阻止删除。全局数据库与历史审计/系统日志保留，不能以清用户残留为由清除系统文件或其他UID数据。


前台 Worker 模板使用 TemporaryFileSystem 显式配置 /home、/root 和 /run/user，客户自己的 HOME 仍由该 UID 的 drop-in 单独挂载并设为可写。本案旧模板实际产生 root:root/1777 的 /home，Worker 拒绝启动 Codex。新安装会校验配套生成器版本；已有服务器一次更新根辅助程序后，由普通 Deploy 走现有发布流程，已有与之后新注册的 Worker 共用同一模板。
