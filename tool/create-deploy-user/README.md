# Deploy 发布、客户开通与受限服务管理

这份准备程序由管理员/root执行一次，给Deploy安装本项目需要的固定特权入口。日常发布、首次项目服务准备、Worker开通和服务管理随后由Deploy完成；修改特权辅助程序本身仍需管理员审核安装。Deploy不加入root/sudo/adm/docker组，不授予任意Shell、useradd、systemctl或install权限。

## 1. 现有账号直接补齐权限

将本目录完整同步到服务器，先阅读源文件和REVIEW-PROMPT.md，再由管理员执行：

~~~sh
sh create-deploy-user.sh
~~~

create-deploy-user.sh需要同目录的manage-services.sh。已有匹配Deploy就地升级，不改密码、不换UID、不删HOME；不要求先清理。Gateway缺失才创建，已符合则保留，仅在确有偏差时修正其nologin/锁定状态；UID/组/用途冲突停止核对，不默认删号重建。

准备位置：

| 位置 | 归属及用途 |
| --- | --- |
| /opt/codex-web-monitor/ | Deploy所有0755；代码、依赖及独立Node运行时；业务进程只读代码 |
| /opt/codex-web-provision/create-user | root:root0700；创建受管普通客户并准备Worker |
| /opt/codex-web-provision/manage-services | root:root0700；固定项目服务、登记Worker、限定站点及诊断入口 |
| /etc/sudoers.d/codex-web-deploy | root:root0440；Gateway三个精确动作及两个零命令行参数的辅助入口 |

各辅助程序及父目录只能由root维护；源码不包含实际密码，可从仓库查看。Deploy的sudo权限允许执行固定入口，不等于允许sudo cat或root登录。脚本不自动安装全局软件，依赖缺失先停止；创建脚本不接受参数，删除脚本无参数仅预览、--apply才执行，均不支持--dry-run。

这次交给用户实际测试的顺序见[TEST-STEPS.md](TEST-STEPS.md)。固定服务操作用root私有flock串行，避免首次域名绑定/服务配置并发覆盖；清理仅移除已核对元数据的固定锁文件。

## 2. Deploy的项目操作清单

所有manage-services请求用标准输入一行，随后关闭输入；不要把参数接到程序路径后。辅助程序只接受下表语法，不接受任意服务名、命令、文件路径或单元内容。

| 请求 | 能力与边界 |
| --- | --- |
| prepare | 检查实际Node/构建存在后，安装固定Gateway/管理进程/Worker模板、root管理的配置和Socket权限，准备Gateway状态目录；daemon-reload/开机启动均在此固定流程内 |
| worker UID | 仅登记已存在的普通非Deploy UID；核对私有组/无sudo及HOME，业务目录以客户UID创建，安装固定Worker配置与Socket；不把root用于客户目录递归改权 |
| start、stop、restart | 仅控制本项目Gateway、管理进程及已登记Worker，保持客户CLI独立；发布命令从Deploy SSH执行，不在管理进程内同步重启它自己 |
| status、logs | 仅列本项目服务状态或最近100条项目服务日志，不开放整个系统日志；应用日志仍须避免密码/会话原文 |
| site 域名 | 首次锁定本项目域名；检测与已有Nginx站点冲突，保留其他站点；后续不能自行接管另一个域名 |
| certificate 域名 | 仅对已绑定域名，通过已有Certbot/ACME账号及固定HTTP挑战目录签发；不代注册账号或接受服务条款 |
| proxy 域名 | 使用项目域名已有证书生成唯一项目HTTPS片段，先nginx -t再重载；失败恢复原项目片段 |
| renew-cert 域名 | 仅续期这个项目证书，校验Nginx后重载 |

例如（真实程序已经构建并发布后）：

~~~sh
printf 'prepare\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'worker 1000\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'start\n' | sudo -n /opt/codex-web-provision/manage-services
printf 'status\n' | sudo -n /opt/codex-web-provision/manage-services
~~~

Node须为项目内/opt/codex-web-monitor/runtime/bin/node，实际入口为dist/server/entry.js。没有构建时prepare会明确拒绝，不安装空服务。服务定义/配置归root；Gateway用codex-web-gateway，管理进程用Deploy，Worker用登记的普通UID。Worker经systemd Socket激活，Socket目录root控制，仅Gateway组能连接；Worker不需要加入Gateway组。Worker隐藏其他HOME，仅绑定自己的sessions只读及upload/trash/state可写，认证文件/SSH目录不可见。

首次开启客户创建前先完成prepare。create-user仍只接收用户名/初始Linux密码两行，不接命令行参数、不回显或记录密码；创建后调用固定Worker登记，返回workerPrepared。Worker健康检查真正成功前不得启用Web绑定；失败保留Linux账号实际结果，不自动删除、不盲目重试。安装Codex、登录ChatGPT和启动CLI仍由客户/管理员在原终端处理。

HTTPS操作要求真实域名/DNS可达、已有Nginx和Certbot/ACME账号；这些配置须先核对，不自动替换系统代理、安装软件或覆盖其他站点。默认上传上限按应用100MiB对应代理101MiB，调整时需同步项目代理设置。

## 3. 检查

以Deploy登录，在仓库根执行，不加sudo：

~~~sh
sh tool/create-deploy-user/check-deploy-user.sh
~~~

检查身份、目录、两个固定sudo入口及已有服务；全部sudo调用带-l，只查询不执行。未知查询失败记SKIP，不把所有非零都当拒绝PASS。完整政策清单仍需人工核对。0表示所列检查全通过；1有FAIL；2有SKIP。服务未安装记SKIP不是账号创建失败。权限位检查不等于真实发布或完整隔离验收。

## 4. 清理当前准备阶段的Deploy残留

就地补权不需要清理；仅在你明确要删除当前Deploy身份/重建时用cleanup-deploy-user.sh：

~~~sh
sh delete-deploy-user.sh
# 上面仅预览；退出Deploy登录会话后，由root实际执行：
sh delete-deploy-user.sh --apply
~~~

本脚本用于当前应用尚未安装的账号准备阶段。Gateway服务或Worker模板/实例已安装时拒绝清理，避免删部署身份影响业务；正常补权直接原地升级。适用时只停止/移除本工具的Deploy管理进程和Socket，撤销完整匹配的sudo规则，删除Deploy账号/空组及两个已校验的root辅助程序。存在其他活动Deploy进程则停止，不强杀、不强制userdel。未知文件/规则不删。

原HOME和发布目录均不递归删除：分别在同文件系统内原子移到/home/.codex-web-deploy-backups/和/opt/.codex-web-deploy-backups/的root私有备份；先归档再删身份，避免旧UID复用接管遗留代码/SSH资料。跨文件系统、链接或归属冲突先停止。Gateway/客户账号、全局状态、客户文件/CLI均保留；重建Deploy后重新发布程序，备份供管理员恢复。Deploy专用初始化令牌先改为root私有，避免GID复用泄露。delete入口转交同目录cleanup执行完整预检/归档，内部身份删除步骤另有原路径守卫，不能绕过归档直接删号。

脚本不是事务：中途失败可能已经停止管理服务或撤销授权。根据实际输出核对后续作，不自动危险回滚或删除数据。系统useradd/userdel自定义钩子仍须在服务器审核。

具体身份、目录和运行写边界见[部署权限说明](../../doc/deployment-permissions.md)，特权源码审核见[REVIEW-PROMPT.md](REVIEW-PROMPT.md)。目标Linux语法解析不等于root安装/权限行为已通过；实际进度与证据以doc/dev-progress和doc/acceptance为准。
