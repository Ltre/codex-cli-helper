# Deploy 发布与受限后台管理账号

codex-web-deploy用于SSH发布，并可作为管理后端身份；客户业务Gateway仍使用nologin的codex-web-gateway，各客户Worker仍使用自己的Linux UID。不新增codex-web-admin账号，也不把Deploy加入root/sudo组。

## 管理员只执行这一份准备脚本

```sh
sh create-deploy-user.sh
```

脚本会准备Deploy登录账号、/opt/codex-web-monitor/（Deploy所有、0755）、root专用辅助程序及限定sudoers。新建账号的密码用passwd交互设置；已有匹配账号重跑不改密码、不删号。脚本不改全局SSH设置，不安装软件、启动Codex或创建空服务。

创建和删除脚本都不接受参数，也不支持 --dry-run；有任何参数就拒绝执行。创建前要求 /home 为root所有、非链接、普通用户不可写；复用Deploy时还要求其HOME不向其他用户或组开放，不自动更改已有HOME权限。

- 发布目录只放构建产物，Deploy可写，Gateway/Worker只读执行。只设置目录本身，不递归改已有文件；日常每次发布前还需检查目录存在且可写，缺失时由管理员修复。
- 辅助程序安装到用户选定的 /opt/codex-web-provision/create-user，root:root 0700，父目录root:root 0755，不在Deploy可写的程序目录内。
- sudoers为 /etc/sudoers.d/codex-web-deploy，root:root 0440；只授权固定Gateway服务的start/stop/restart，以及无参数的root辅助程序，不授权任意useradd、Shell或systemctl。
- 受限辅助程序只创建codex-user-前缀的普通客户账号。管理后端经标准输入提供用户名/初始Linux密码两行并关闭输入，不放命令参数或日志；此入口禁止sudo输入记录。密码与Web认证独立。
- 已有服务必须User=codex-web-gateway。首次真实服务单元、配置及状态目录由管理员安装；所有单元/drop-in由root维护，不能引用Deploy可写的单元文件，也不能让提权前后置命令执行Deploy可改代码。

账号创建入口已写入脚本，Web界面、Worker就绪和自动绑定尚未实现。不能把权限准备说成产品管理功能已完成。若管理后端通过sudo调用辅助程序，它的NoNewPrivileges/文件系统沙箱不能照抄普通Gateway模板，需单独在Linux验证。

删除Deploy时由管理员运行delete-deploy-user.sh：撤销本工具的sudoers授权，移除账号/空组；保留HOME、项目数据和root辅助程序，不删除客户账号，不强杀或递归删目录。HOME保留会阻止直接新建同名账号，应先核对数据/属主，不默认先删再建。sudoers有未知改动时停止，不误删管理员自定义规则。

脚本不是事务：创建中途失败可能已留下账号、目录或权限，删除中途失败可能已撤销sudo而保留账号，不表示所有改动都回滚。先核对实际状态再续作。系统 useradd/userdel 的管理员钩子也可能执行额外动作；服务器审核时应只读核对这些钩子，不能仅因没有 -r 就断言系统工具绝不会动其他数据。

身份、所有目录与写入范围、root操作和进程对应统一见[部署权限说明](../../doc/deployment-permissions.md)；服务器只读校验用[REVIEW-PROMPT.md](REVIEW-PROMPT.md)。本次未在Linux运行，也不做Windows Bash测试；旧QWEN报告不覆盖新增能力。部署前必须用实际目标系统校验。

## 创建后的只读检查

将[check-deploy-user.sh](check-deploy-user.sh)同步到服务器，在仓库根以 codex-web-deploy 登录身份执行（不要加 sudo）：

```sh
sh tool/create-deploy-user/check-deploy-user.sh
```

脚本只检查身份、组、HOME、发布/辅助目录权限、密码状态、sudo授权和已有服务User；所有sudo调用都带-l，仅查询权限，不执行helper、不创建/删除用户或文件、不启动/停止服务。发布目录用-w判断访问权限，不实际写文件；sudo拒绝样本不能代替对完整授权清单的人工核对。

脚本不会读取root私有辅助程序内容，安装内容/版本是否与仓库一致仍需root另行校对；不接收密码、私钥或SSH连接信息。

输出PASS/FAIL/SKIP；退出码0为已列检查全部通过，1为有FAIL，2为有SKIP待补查。尚未安装Gateway服务时记SKIP，不误判账号创建失败。服务器sudo策略若要求列权限也认证，脚本不弹密码或尝试运行提权命令，由root单独核对。完整sudo清单可能包含主机/规则信息，反馈时不要夹带密码、密钥、Token或SSH连接信息。脚本尚未在本地Linux/目标VPS实测。
