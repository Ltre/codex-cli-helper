# SG_TX 旧回复图片预览反馈与单条消息诊断

2026-12-23，新加坡时间。用户反馈与附件为人工来源，原消息发送时刻见截图及[问答](../../prompt/QA-log/QA-20261223.clog)。当前基线 `dev/2612-s3`、`1908c5033ea6ad23ed7fb96edf129d57d0889daa` 加工作区差异。对应 Q-261222-1 第 8 条、[TKT-202612-0012](../tickets/202612/%5B处理中%5D0012-SG_TX旧会话图片预览失败.md)和[入口需求](../../prompt/routemap/change-requests/20261223-历史消息五次单击调试.md)。

| 项目 | 来源与实际结果 | 状态 |
| --- | --- | --- |
| 旧回复 7 个预览项无法载入 | 用户截图显示 7 项全失败。 [故障图](../../prompt/bug/bug-261223/sgtx-liuq2-session-images-null.jpg) | `FAIL` |
| 新回复的预览 | 用户截图显示两张预览成功。 [新回复](../../prompt/bug/bug-261223/sgtx-liuq2-session-images-success.jpg) | `PASS`，仅该样本 |
| 删除恢复网盘目录 | 删除时 PNG/JPG 两预览失败，恢复后重新打开会话成功。 [删除](../../prompt/bug/bug-261223/sgtx-liuq2-session-images-del-test.jpg) · [恢复](../../prompt/bug/bug-261223/sgtx-liuq2-session-images-restore-test.jpg) | `PASS`，仅该对照，不作为 7 张图丢失证据 |
| SG_TX 原回复记录 | 直连 SSH 核对版本 `20261222-01d4a56c0dc24f9c89aaf2985aff99c9`，前后台 HTTP 200。客户 HOME 下两份业务库、原生 DB、Rollout 和图像目录全部在 `stat` 阶段返回 `Permission denied`。 | `BLOCKED` |
| 原图优先和重新请求 | 代码核对原生 `savedPath`、图片归并与匹配副本的备用顺序。既有内容配对用例通过，另用隔离样本验证缓存同源图，而 HTTP 返回 404 时，新旧图库结果不同。 | `PASS`，仅代码和样本 |
| 每条消息诊断 | 隔离浏览器验证四下不打开，第五下打开当前消息，主源 `generated` 返回 404/ENOENT 后备用 `upload` 返回 200，复制内容符合窗口，切到用户消息不串用前条记录。`npm run typecheck` 和 `npm run build` 通过。 | 自动 `PASS`，线上该功能 `NOT_RUN` |

本次新增调试入口留在本地，原故障未采取修改。用户已明确以单条消息右上角的五次点击为入口。服务器只读排查实际错误的后续证据可来自该客户 Worker 的 `conversations.sqlite`、`client-activity.sqlite` 及原回合 JSONL。

## 2026-12-23｜PWA 现场诊断与原图核对

用户从已安装的 SG_TX PWA 取得消息诊断，随后用现有发布权限直连验证。反馈的发送时刻未提供，首次记录于 03:02:22 +08:00。对应 Q-261222-1 第 8 条和 TKT-202612-0012。机器及配置使用 SG_TX，本地源码基线仍为 `1908c5033ea6ad23ed7fb96edf129d57d0889daa` 加既有差异。调试入口的已验发布基线见[发布复验](20261223-R01-auto-SG_TX五连点发布复验.md)。

| 项目 | 实际证据 | 状态 |
| --- | --- | --- |
| 2026-12-21 23:44:14 旧回复，回合 `01a29941-cff2-7290-b7f7-7e728c766f13` | 七次主源均为 `generated`，共同目录 `01a29941-cf7a-74d0-8797-fc8ad20f3cf2/`。全部 404 / ENOENT，无备用请求记录。 | `FAIL`，已定位读取阶段 |
| 2026-12-22 07:45:10 对照回复 | 同一运行环境中的 `jjj_compress_1/狐狸与太阳-反色.png` 和同名 JPG 均以 `upload` 主源获得 HTTP 200。 | `PASS`，仅该对照 |
| 七张原图物理状态 | Worker 以 UID 1004 运行并绑定对应 HOME，原图根为 HOME 内 `.codex/generated_images`。发布账号对共同目录及七个完整路径执行 `stat` 皆收到权限拒绝。 | `BLOCKED`，七张均未核实存在性 |
| 工作目录图像来源 | Node 定向验证中，网盘 PNG 指向 `/api/files/preview?source=upload`，工作目录 PNG 指向 `/api/files/reference?source=workspace`。Worker 的文件引用路由仅对网盘来源启用图片媒体分支。 | 已核实当前覆盖缺口，真实 CLI 任务 `NOT_RUN` |

HTTP 404 来自 Worker 返回的文件系统 ENOENT。缺少项可能是文件本身或其父级路径。SSH 发布账号的权限拒绝来自另一身份，不能用来推断七张图已删除。若七个文件在当前 Worker 的挂载环境中存在且可读，再追查路径转换及实际打开位置。未修改产品和部署。诊断原文见[问答](../../prompt/QA-log/QA-20261223.clog)，后续来源要求见[变更记录](../../prompt/routemap/change-requests/20261223-图片原始来源路径要求.md)。

## 2026-12-23｜七张原图恢复及复验

本轮基线沿用 `dev/2612-s3 / 1908c5033ea6ad23ed7fb96edf129d57d0889daa`，现网版本未切换。用户回报原图仍失败，并授权以客户 Linux 身份核查及恢复。提问原始时间未提供，记录于 03:19:28 +08:00。用户的现场截图、实际命令与错误分别见[问答](../../prompt/QA-log/QA-20261223.clog)和[开发日志](../dev-log/dev-20261223.md)。

| 检查 | 实际结果 | 状态 |
| --- | --- | --- |
| 七个原图路径 | 登录发布账号后，以用户授权的客户 Linux 身份 UID 1004 执行检查。生成图根存在，原回合子目录及七个原图文件都返回 ENOENT。 | 故障原因已确认 |
| 交付 ZIP | ZIP 完整可列目录，包含 5 张处理后的 JPG。与原始 7 张 PNG 独立，未修改。 | `PASS` |
| 恢复来源与范围 | 原生事件 `item_completed` 的路径和回合标识逐一匹配。校验 Base64、PNG CRC、尺寸及 SHA-256 后原目录原名落盘。七张均为 1254 × 1254，共 13,394,351 字节，恢复的数据与原生事件逐字节一致。 | `PASS` |
| 同身份读取 | SG_TX 以 UID 1004 和服务运行时执行预览同款 FileGuard、生成根解析及 MIME 识别，七张均通过，哈希逐一吻合。 | `PASS` |
| 运行中 Worker HTTP / 已登录 PWA | 直连 Worker 套接字时现有目录访问权限拒绝，Windows 自动化内核初始化失败，尚未验收浏览器最终显示。 | `BLOCKED` |

共用目录为何消失仍未知。现有生图专项清理代码逐项删除通过保护校验的单个文件，不删除该共同目录。无发布、服务重启或客户认证配置改动。
