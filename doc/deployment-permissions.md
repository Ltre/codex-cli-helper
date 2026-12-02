# 部署账号、进程与文件权限

> 当前有效约定：Deploy 负责发布，并可运行受限管理后端；Gateway 保持 nologin，运行客户业务入口；每位客户有自己的普通 Linux 用户和 Worker；不新增 codex-web-admin 账号。本文是部署/实现约束，实际准备与验收状态只看 doc/dev-progress/，不据本文宣称程序已部署。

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

## 5. 初始化与日常发布

1. 不假定Gateway已存在：先查存在性、UID/GID和组、密码锁定/nologin、额外提权与特权Socket、已有服务引用，以及本文第1～3、6节的目录/读写边界。缺失才由管理员/root创建，符合则保留；确定偏差后才定向修正并记录前后结果，不默认删号重建、改UID或递归改权。同名账号用途/共享服务有冲突时先核对影响。原create-gateway-user.sh遇同名账号会直接跳过，跳过不代表核验通过。
2. 管理员从已审核可信来源运行新版Deploy准备脚本一次：检查/创建Gateway和Deploy、项目权限，安装两个root所有的固定辅助入口与限定sudo；已有匹配Deploy不删号、不改密码/UID。安装/更新特权辅助程序本身仍需管理员，Deploy不能自行改写自己的权限边界。
3. 首次产品就绪并发布后，Deploy通过manage-services的prepare请求生成固定systemd单元/配置/Socket和状态目录；没有实际Node/构建时拒绝，不安装空服务。服务定义始终归root，程序只以Gateway/Deploy/各客户UID运行，不以root运行Deploy可改的代码。
4. 日常Deploy登录后检查项目目录存在、非链接且可写；缺失/不可写则停止，由管理员重跑准备脚本修复，不给整个/opt开放写权限。
5. 发布/更新构建产物，确保运行身份可读取；成功后用限定start/stop/restart命令操作codex-web-gateway.service，核对服务身份/状态/应用响应。
6. 管理后端沿用Deploy身份，由固定管理Socket激活；客户创建成功后通过固定入口登记Worker，Worker健康检查真正就绪后才绑定。Deploy通过受限入口管理本项目Gateway、管理进程及已登记Worker，读项目状态/日志；不授予任意systemctl或全系统日志读取。

Gateway的系统级创建/修正使用root维护的准备步骤；Deploy既有限定sudo及codex-user-客户辅助入口不提供任意系统账号修改权限。最新用户决定见[恢复与按需检查准备要求](../prompt/routemap/change-requests/20261203-恢复R01并按需检查准备Gateway.md)。

项目站点通过固定入口首次绑定未占用域名，随后只处理该域名及唯一Nginx片段/证书；验证配置后重载，失败恢复，不改其他站点。要求真实DNS、已有Nginx/Certbot和ACME账号，不自动注册账号或接受服务条款。精确请求/前置见[工具说明](../tool/create-deploy-user/README.md)。

Deploy就地升级无需删除。当前准备阶段确需清理时用delete-deploy-user.sh默认预览、--apply明确执行（转交同目录cleanup）；发现Gateway服务或Worker模板/实例已安装就拒绝，避免影响业务。适用时仅清理管理进程、本工具授权/入口及Deploy身份，HOME和发布目录分别原子归档到/home与/opt下的root私有备份，再删账号，防止孤立UID复用；Gateway/客户身份、全局状态与客户数据/CLI保留。保护Deploy专用令牌避免GID复用泄漏。不强杀、不强制删号、不递归删除，未知文件/规则或归属冲突停止。delete内部身份删除步骤仍有HOME/发布目录已归档守卫。

本次补齐依据见[完整部署权限与清理决定](../prompt/routemap/change-requests/20261203-补齐Deploy受限部署权限与安全清理.md)。原基础账号检查不能替代新增特权入口的实际安装/开通/服务/清理验证。

## 6. 进程隔离与验证门槛

Gateway/Worker需用文件接口授权、Linux UID/目录权限、systemd允许写路径、HOME隔离等共同落实上述白名单；仅创建账号或使用nologin不能证明不越界。Gateway状态可用StateDirectory=codex-web-monitor、StateDirectoryMode=0700在服务启动时准备。

若管理后端使用Deploy并通过sudo调用root辅助程序，它的服务沙箱必须单独设计：NoNewPrivileges会阻止sudo提权，继承的只读/etc或隐藏/home也会阻止账号创建。不能照抄Gateway/Worker模板、不能全局关闭隔离；需在实际管理服务上核对并完成权限正负向测试，再开放管理功能。

不同UID的服务不得复用同一个StateDirectory/RuntimeDirectory所有者配置，避免systemd自动改权；Gateway数据库状态目录不能交给Deploy管理进程管理。

临时文件应在明确受控的状态/业务目录中；PrivateTmp意味着独立可写临时区，不等于不写临时文件。只读挂载也不能替代Unix Socket ACL/服务端绑定鉴权。越权路径、链接/竞态、跨UID、输入注入、已有账号修改、额外sudo参数及密码泄漏都需要Linux/接口实测，失败即阻断对应功能，不以静态检查冒充通过。

参考：[主规范](../prompt/idea/master/系统完整需求与技术规范-v1.0.md)、[sudoers](https://manpages.debian.org/trixie/sudo/sudoers.5.en.html)、[systemd执行环境](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)。当前实际状态仍以[进度](dev-progress/status.md)与[验收](dev-progress/acceptance.md)为准。
