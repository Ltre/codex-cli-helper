# 服务器侧复核提示词：Deploy完整受限部署与清理

请检查本目录create-deploy-user.sh、内嵌create-user、manage-services.sh、delete-deploy-user.sh、cleanup-deploy-user.sh和check-deploy-user.sh，先读README及doc/deployment-permissions.md。只读审查，不执行/source创建、授权、服务或清理动作；可以sh -n/bash -n和systemd-analyze verify，不安装检查工具，不改系统，不输出密码、Token、私钥或SSH连接信息。

目标：管理员一次安装固定root入口；日常Deploy能完成项目发布、真实服务准备、普通客户及Worker开通、项目服务控制和限定站点，不靠sudo ALL或新增admin账号。Gateway/管理进程/Worker分别用其约定UID，root不运行Deploy可修改的项目代码。

重点核对：

1. 参数/注入：创建拒绝全部参数；delete/cleanup零参数预览、仅--apply执行，其他组合拒绝。delete的--identity-only为内部步骤，仍须root且HOME/发布目录已归档；不得绕过完整清理。两root入口无命令行参数，标准输入限长/总超时、NUL/控制/额外行拒绝，operation/UID/域名白名单。不得eval、拼接Shell或接收任意路径/单元内容。
2. root入口及全部父目录不可被Deploy/客户改写；sudoers先visudo解析再安装，接受完整匹配的当前/已知旧规则，不覆盖管理员未知政策；NOPASSWD、NOSETENV、NOLOG_INPUT和两个空参数入口含义正确。
3. 账号：Deploy就地升级保留密码/UID；Gateway缺失才创建、符合不变、只做锁定/nologin定向修正，UID/组冲突停止。客户只建新普通codex-user-账号，不改已有用户；密码只进入chpasswd标准输入，不进参数/日志。账号创建后Worker失败须返回真实UID/workerPrepared=false且不绑定、不自动删除。
4. 服务：roothelper只生成固定单元/配置，所有ExecStart实际以Gateway/Deploy/客户UID执行。管理服务必须能合法sudo，不能照搬NoNewPrivileges/只读etc/home导致创建失败。注意systemd的%h不是目标User HOME，用户路径必须来自已核验passwd并逐实例固定。未知单元/实例/额外drop-in应拒绝，不能把模板User检查绕过为root实例。
5. Worker：限定普通非Deploy UID、私有组/无sudo/不可写Docker Socket。客户目录的创建/权限操作必须runuser以客户UID完成，root不得对其不可信HOME递归写入或chown。Socket由systemd管理在root目录，只允许Gateway连接；Worker不共享Gateway组。ProtectHome=tmpfs只绑定本客户sessions只读及upload/trash/state可写，认证/SSH目录不可见。
6. root写范围：仅固定项目单元/路径、已登记UID的固定drop-in、项目配置/状态/Socket，必要daemon-reload/enable及本项目启停；没有任意systemctl、install、Shell或全系统journal读取。使用root管理的系统工具，不能由root调用Deploy可替换的Node/脚本。
7. Nginx/TLS：首次锁定项目域名并检查其他站点冲突；请求只接受已绑定域名，不接受自定义配置正文/证书路径。只写唯一项目片段，nginx -t通过后重载，失败/信号清理及回滚；签发依赖既有ACME账号/DNS，不自动接受条款或安装全局软件。
8. 清理：仅用于尚未安装Gateway/Worker的当前准备阶段，检测到已安装/运行的业务单元须拒绝。停止/归档前先核对固定路径/标记/属主/模式/链接及完整已知sudo规则；活动SSH/其他进程阻止删号，不强杀、不userdel -r/-f。HOME和发布目录先同文件系统原子归档到/home与/opt下的root0700私有父目录，再删身份，防止旧UID复用接管代码/SSH资料。UID复用/挂载/未知属主先停，不递归复制删除。Gateway/客户身份、全局状态及客户数据保留，Deploy令牌先root私有；内部身份删除发现HOME/发布目录未归档须拒绝。delete公开入口应正确转交cleanup，不能无限递归或丢失退出状态。
9. 检查器：全部sudo -l仅查询，不能执行helper；负向查询未知失败记SKIP而非一律PASS。只读元数据/语法不能说实际root配置、Worker健康、Web绑定或隔离已通过。
10. 本机原来已经安装的create-user/规则是旧版，语法PASS不代表新版已安装。核对实际文件SHA/版本以及有效sudo；任何真实安装/创建/清理须另按用户明确执行范围进行，不自行留下测试用户/服务/证书。

返回实际命令/版本/退出状态、问题行号、触发条件及最小修正；分别列PASS/FAIL/BLOCKED/NOT_RUN。不要为形式追加权限或制造空服务，不要改根AGENTS/README或历史记录。
