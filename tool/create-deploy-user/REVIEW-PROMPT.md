# 交给服务器 Agent 的校验提示词

只读检查本目录创建/删除脚本、内嵌辅助程序及README，并读[部署权限说明](../../doc/deployment-permissions.md)。不执行或source准备脚本/辅助程序，不修改账号、目录、sudoers、服务或SSH，不安装工具；输出不含密码/密钥/Token或连接信息。

当前用户决定：Deploy负责SSH发布，并允许管理后端沿用Deploy；业务Gateway保持nologin，用自己的UID；客户Worker/CLI各用自己的普通UID。没有codex-web-admin账号。Deploy不加入root/sudo组，创建客户权限通过固定root辅助程序委托。

请在实际Linux核对：

1. 外层脚本sh -n；将引号heredoc内辅助程序仅解析/提取后做bash -n（不得运行创建）。核对Bash -p、read边界/超时、useradd/chpasswd、visudo和sudo版本/参数支持，缺工具只报告。
2. 创建/复用Deploy是否保留原有密码、区分Gateway UID、避免额外组；HOME/组/目录冲突及中途失败不删数据。原Gateway创建脚本保持用户回退版本；脚本回退不等于已改变服务器账号。
3. 创建Deploy时检查/创建/准备 /opt/codex-web-monitor/ 的Deploy写权限、Gateway/Worker只读执行；不开放整个/opt，不跟随链接、不递归改权。日常发布前也必须查目录存在且可写。
4. /opt/codex-web-provision及全部父目录是否root控制、Deploy不可替换；辅助程序root:root 0700，无法由Deploy改写，不能放进可写发布目录。已有同名未知文件/链接应停止；安装更新必须来自受信审核源。
5. sudoers先visudo校验再安装、root:root 0440；仅精确Gateway start/stop/restart和辅助程序无参数入口（空参数规则），无通配符/任意useradd/Shell权限。helper入口NOLOG_INPUT/NOSETENV是否支持且生效；sudo -l只查询，不启动服务。
6. 辅助程序必须UID0、零argv、非终端受限stdin；只接收受管用户名/初始密码两行，拒绝越界长度、非法前缀、控制字符、额外输入、已有账号/组/HOME。固定普通UID/GID范围、HOME/Bash/私有组/无附加组；密码只进入chpasswd管道，不落文件或日志。输入和密码失败不得修改其他账号；已创建残留须如实报告，不自动危险回滚。
7. 删除Deploy是否撤销当前或已知旧版精确sudoers规则，保留客户账号/数据与root辅助程序；不能强制userdel、递归删除或强杀。未知授权内容不覆盖/不误删。
8. 实际服务单元/drop-in由root维护且不能被Deploy替换，Gateway User正确，无提权前后置命令执行可写代码。管理后端调用sudo时需独立检查NoNewPrivileges和/etc、/home挂载，不能把Gateway沙箱照搬导致创建失败；普通客户与业务Gateway不得获取这些管理授权。
9. 现在只检查源码/权限声明，真实Web鉴权、Worker注册、绑定事务和创建/失败恢复尚未实测，不能写成PASS。若需真实账号创建/删除试验先另获本次测试授权，不留下测试用户或擅自改变原服务。

给出结论、实际只读命令与结果、问题行号/触发条件及最小修正；区分静态/外部资料和现场行为，不为了形式扩展脚本。

补充复审：确认外层两脚本在任何系统修改之前拒绝全部参数（含 --dry-run）；/home 父目录受root控制，已有Deploy HOME私有；辅助程序在两行后遇到NUL也必须拒绝，不能被read静默跳过。只读核对 /etc/login.defs 中USERDEL_CMD、/etc/default/useradd及实际存在的 /etc/shadow-maint/ 创建/删除钩子，不执行这些钩子；确认中途失败可能保留部分状态，不盲目重试或清理。
