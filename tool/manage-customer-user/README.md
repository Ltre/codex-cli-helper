# 受管客户 Linux 用户扫描与删除

在服务器以 Deploy 执行，脚本可从任意工作目录调用。仅适用于本系统标记的 `codex-user-` 普通客户；与 Web 账号删除、Deploy 准备期删除分别处理。

```sh
sh /项目源码路径/tool/manage-customer-user/manage-customer-user.sh 1003
```

先核对 JSON 中的用户名、UID、HOME 清单、HOME 外归属文件、Worker 文件、进程、扫描挂载及阻断项。扫描不会删除或解绑，会在 root 私有目录保存有效期十分钟的待确认记录；不可把扫描成功当作已删除。

只有没有阻断项时才返回 `confirmation`。管理员核对后执行：

```sh
sh /项目源码路径/tool/manage-customer-user/manage-customer-user.sh --delete 1003 上次扫描返回的confirmation
```

随后还需输入 `DELETE`。不要用示例 UID 直接删除真实客户，不要将确认值保存到聊天或公共日志。Web 后台“受管 Linux 客户”提供同一流程，要求输入用户名确认。

- GECOS 必须为 `Codex Web customer`，UID/GID 为普通范围，私有组无附加组，HOME 必须为 `/home/用户名`、该 UID/GID 所有、0700、非链接，Shell 为 Bash。
- Web 绑定检查同时在 Gateway 与 root 辅助程序执行；仍绑定的用户可以预览，不能删除。
- 扫描本机已覆盖文件系统中的 UID/GID 归属文件及整个 HOME 清单。有 HOME 外归属文件、未知文件系统、子挂载、未知具体 Worker 单元、额外配置、非 Worker 进程、邮件/定时任务/linger 等残留时停止。超出两千条 HOME 预览也停止，避免截断清单后盲删。
- 确认值单次使用，删除前重新扫描、核对身份/HOME inode/范围。只停止该 UID 的 Worker，移除其已核验的配置、HOME、账号和空私有组；不删除共享服务模板、其他用户、全局数据库或历史审计/系统安全日志。
- 整体不是事务；中途失败可能已经停止 Worker 或移除部分配置，必须检查实际状态后重新扫描，不能盲目重试。未知范围交由管理员核对，本工具不会以“清理干净”为由扩大递归删除路径。

特权实现为同组准备工具安装的 `manage-customers.py`，目标 `/opt/codex-web-provision/manage-customers` 为 root:root/0700，通过已有零参数 `manage-services` 的固定请求进入；没有新增任意 sudo 或 Shell 权限。`create-deploy-user.sh` 同步安装当前源码。旧 `tool/deprecated/delete-putong-user.sh` 不作为本流程入口。

真实删除仍需管理员确认；本次现有 UID1003 只扫描，未执行删除。实际结果以 `doc/dev-progress/` 和详细验收为准。
