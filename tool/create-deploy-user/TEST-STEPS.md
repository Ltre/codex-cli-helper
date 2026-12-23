# 本次只测试Deploy账号准备

## 创建前

旧环境清理结果以doc/dev-progress/status.md为准，不重复运行只针对旧状态的临时删除脚本。将已审核的创建源码放在root管理的目录（例如/root/create-deploy-user/）；两个源文件及从该目录到根目录的全部父目录不能由非root改写。普通用户目录中的源码会被拒绝，不能靠注释标记或单纯改属主来确认最初来源可信。

使用同版完整目录，包括 `customer-shell/` 子目录。管理员可先做语法检查，再一次初始化：

~~~sh
sh -n create-deploy-user.sh
sh -n delete-deploy-user.sh
sh -n check-deploy-user.sh
bash -n manage-services.sh
bash -n customer-shell/install.sh
sh create-deploy-user.sh
systemctl list-unit-files 'codexch-customer-shelld@*'
~~~

失败时先看输出的阶段并核对现场，不能假定已回滚。root可用getent passwd codex-web-deploy及visudo -c确认账号/政策；修正原因后重跑，已知现有UID/HOME/密码保留。如果账号已创建但首次密码尚未设置完成，无论在哪个阶段失败，都由root单独执行passwd codex-web-deploy；重跑脚本不会自动重设已有账号密码。

以 Deploy 登录后执行 `sh check-deploy-user.sh`。验证账号、目录、固定 sudo、独立 Shell 安装文件及现有受管客户的已启用 Socket。全新机预期为 0 个 Socket。业务发布和首个客户开通后，用 `codexch-customer-shell <客户Linux用户名> -- id` 及交互 PTY 复验。

现有Deploy可以直接补权，不必删除。确需测试删除/重建时，退出Deploy会话，由root执行：

~~~sh
sh delete-deploy-user.sh          # 预览
sh delete-deploy-user.sh --apply  # 归档原HOME/发布目录，再删除账号和本工具授权
getent passwd codex-web-deploy   # 删除成功应找不到
systemctl list-unit-files 'codexch-customer-shelld@*' # 准备期清理后不再有受管模板
sh create-deploy-user.sh         # 需要重建才执行
~~~

创建不接受参数；删除只接受无参数或--apply。不要用--dry-run或--identity-only。不要拼接恶意Shell命令来测试输入，应由审核工具用独立参数传递。

从同版、root 管理的完整源码目录运行清理。发现业务部署痕迹、授权或 Socket 时应停止。账号和初装检查通过后进入发布，首次真实 Linux/systemd 验收单独记录。
