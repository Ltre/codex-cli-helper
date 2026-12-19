# 桌面客户端构建规则

本规则适用于通过 `tool/build-desktop/build.ps1` 或其他入口构建 Windows 桌面客户端。项目内路径从仓库根目录计算。

## 1. 检查并初始化接口线路配置

从 `.local/deploy-setup/deploy-setup.json` 选择 Profile 的 `api` 数组，格式采用[发布配置示例](../deploy-via-ssh/deploy-profiles.example.json)。每条线路必须填写 `id`、`name` 和 `api`，线路允许重复填写。第一个 `id` 为 `main` 的线路作为默认线路。保留用户的本地配置，不生成可能被误当成正式地址的默认线路。

## 2. 将接口线路随桌面客户端构建

校验完成后，在编译时读取本地配置，将线路的 `id`、`name`、`api` 内嵌到生成的桌面客户端。客户端启动时可直接使用内嵌数据，无需随 EXE 分发原 JSON。配置及备份留在 Git 忽略的 `.local/`，真实线路值只进入客户端构建产物，避免写入受版本控制的源码、文档或构建日志。

**接口填写与构建脚本同步交付。** 使用 `build.ps1 -All` 构建配置中的全部 Profile，或用 `build.ps1 -Profile <Profile>` 构建其中一个。各自在 `dist/desktop/<Profile>/` 生成同名 `CodexCH.exe`。在 Windows 文件属性「详细信息」的「文件说明」核对 `CodexCH (<Profile>)`。发布专用的 `-EndpointLines` 和 `-ReleaseProfile` 负责将相同线路和 Profile 写入服务器下载包。

两版放在同一目录时，正式版使用既有 `data`，测试版使用 `data-test`，线路选择及记住的登录状态各自保存。发布的下载包也使用对应目录。

客户端首次运行或用户尚未选择线路时，自动使用内嵌配置中 `id` 为 `main` 的接口。正式线路设置提供后，用户可在顶栏齿轮打开的设置中切换预置线路，也可填写其他接口地址并设为当前线路。用户已保存的选择优先于构建时的默认线路。

正式线路设置提供前，仍在「当前传输配置」弹窗中只读显示内嵌线路的名称和地址。需要临时指定其他接口时，可以继续使用现有的 `-url` 启动参数。
