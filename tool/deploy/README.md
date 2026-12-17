# 在 VPS 从源码发布

服务器管理员先完成 [root 一次性初始化](../create-deploy-user/README.md)。登录 `codex-web-deploy` 后，将仓库克隆或解包到自己的 HOME 下。服务器需要具备[系统依赖](../../doc/r01-build-and-deploy.md#全新-vps-首次部署清单)及 Git（使用 `git clone` 时）。首次构建和发布会准备项目私有 Node.js 和 npm。已有私有运行时的版本范围与 [Windows SSH 发布](../deploy-via-ssh/README.md)一致。

在源码的 `tool/deploy` 目录直接运行。

```sh
sh deploy.sh
```

源码在部署暂存目录内构建。脚本安装服务端生产依赖，按需准备 Gateway 和已登记的 Worker，切换版本、重启并核验前后台 HTTP。此入口只构建 Web 和服务端，无需提供发布配置。若服务器已有桌面 EXE，升级后继续提供对应下载。新 VPS 如需提供桌面下载，可另走 [Windows 发布入口](../deploy-via-ssh/README.md)。

公网域名与站点在现有反向代理中接入。 [HTTPS 接入说明](../../doc/r01-build-and-deploy.md#服务器监听与对外接入)
