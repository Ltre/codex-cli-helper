
# 简易使用说明

注：傻逼AI别动这个文件！

## 初始化 (简要)

全新部署时，由 root 运行项目的 `tool/create-deploy-user/create-deploy-user.sh`，同目录的 辅助程序`manage-customers.py` 会随部署账号和受限入口一起安装。

之后就不用root，除非以后辅助程序有更新补丁。


**全新 VPS 已有 root 一次性初始化入口。** 同版本的 `tool/create-deploy-user` 目录已包含核对过的历史必要变更。新机运行一次 `create-deploy-user.sh` 即可安装三份辅助程序，无需补跑历史脚本。 [root 初始化说明](tool/create-deploy-user/README.md)

| 安装到 `/opt/codex-web-provision/` 的文件 | 当前来源和用途 |
| --- | --- |
| `create-user` | 由初始化脚本内嵌生成，用于创建受管 Linux 用户。 |
| `manage-services` | 来自 `manage-services.sh`，负责 Gateway 和 Worker 的服务准备、启停与隔离。 |
| `manage-customers` | 来自 `manage-customers.py`，负责残留扫描、进程识别与清理。其 SHA-256 与你最后一次 root 安装的回执完全一致。 |

### 全新 VPS 的执行顺序

1. 以 **VPS root** 身份把同版本的整个 `tool/create-deploy-user` 目录放到 root 控制的目录，执行 `sh create-deploy-user.sh`，然后验证 `codex-web-deploy` 可以 SSH 登录。
2. 在 **Windows 工作站**上先运行 `tool/build-desktop/build.ps1` 生成 EXE，再运行 `tool/deploy-via-ssh/deploy.ps1`。SSH 发布会在首次部署时自动调用 `prepare`，准备服务、配置和 Socket，并检查前后台。
3. 通过 `tool/localtest-via-ssh-tunnel/start-tunnel.ps1` 打开**管理后台**，绑定管理员 TOTP，建立客户及 Worker，验收会话和文件收发，然后接入 HTTPS。 [全新 VPS 首次部署清单](doc/r01-build-and-deploy.md:13)

### 核查后的改动与验证

原发布预检只检查 `manage-services` 是否存在，也可能在新机没有桌面 EXE 时报告成功。现已在安装依赖和停服务前核对三份受限辅助程序、两项 sudo 授权、服务工具和 EXE。已有服务器仍可沿用旧 EXE。预检核对辅助程序的元数据和授权，已安装内容的逐字节核对由 root 按清单执行。 [发布预检](tool/deploy-via-ssh/deploy-release.sh:26)




## 一些捷径

本地与服务器建立SSH隧道以127.0.0.1测试：
	tool/localtest-via-ssh-tunnel
	
在部署的服务器上管理服务：

	tool/manage-service

本地与服务器建立SSH隧道以管理服务：
	tool/manage-service-via-ssh-tunnel