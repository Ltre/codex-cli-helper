# 图片批量压缩接口

本分支已经提供前台 Web HTTP 接口。Linux 运行环境里的 SKILL 目前没有受支持的直接调用凭据、命令或本地回环入口。Worker 的 Unix Socket 属于服务内部接口，无法代替客户身份鉴权和奶粉结算。不要从浏览器导出 Cookie 或向 SKILL 传递登录凭据。

## Web 会话中的调用

请求由同一前台站点下已登录的用户发起。每次明确携带 `environment` 查询参数，其值取自用户当前运行环境。写入和取消请求需要由页面使用当前 Web 会话的 `X-CSRF-Token`。响应只包含授权账户对应环境的任务。

| 请求 | 用途 |
| --- | --- |
| `GET /api/files?environment=…&path=…` | 读取目标父目录，取得源条目的网盘相对路径和 `version`。根目录可用空路径。 |
| `GET /api/files/compression?environment=…` | 返回 `{jobs, rate}`，用相同的任务 ID 查询状态。 |
| `POST /api/files/compression?environment=…` | 创建压缩任务并返回任务记录。 |
| `DELETE /api/files/compression/<id>?environment=…` | 取消排队任务，或请求正在执行的任务在安全边界结束。 |

提交 JSON 示例。实际运行环境、路径与版本值从该用户的文件列表读取。

```js
const query = new URLSearchParams({ environment });
const id = crypto.randomUUID();
const reply = await fetch('/api/files/compression?' + query, {
  method: 'POST',
  credentials: 'same-origin',
  headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf },
  body: JSON.stringify({ id, path: entry.path, version: entry.version, scale: 100, quality: 90, expectedRate: rate }),
});
if (!reply.ok) throw new Error((await reply.json()).error);
const job = await reply.json();
```

- `id` 是一次任务的 UUID。用同一 ID 和同样的参数重试；将已使用的 ID 用于不同参数会返回 409。
- `scale` 和 `quality` 均为 1～100 的整数百分比。100 表示尺寸保持原有比例。
- `expectedRate` 可填列表中读取的 `rate`，避免价格变化后按未核对的价格提交。
- `state` 为 `queued`、`running`、`done`、`failed` 或 `cancelled`。状态记录同时提供 `total`、`done`、`skipped`、`destination`、`fee`、`cancelling`、`error` 和源路径。作业进度可按已经处理或跳过的图片数计算。取消在下一次轮询确认，已完成的输出保留。
- 支持目录或单张图片。目录结果保留层次，输出目录名使用递增后缀。单图结果与原图同目录。限制为每个文件 50,000,000 字节、每张图 4000 万像素，以及一次遍历最多 20,000 个条目、64 层目录。系统最多并行两项，每个账户最多有 12 项运行中或排队的任务。
- 常见格式包括 PNG、JPEG、WebP、GIF、AVIF、TIFF，以及非压缩的 24 位和 32 位 BMP。JPEG 结果只保存一帧。
- 按每 5 张成功图片为一组向上取整，乘以受理时费率。提交时冻结报价，最终按成功数结算。未产生成功输出时释放冻结。余额不足、源版本变化、任务上限、路径权限等错误均应直接展示接口返回的 `error`，重试前重新读取文件信息和费率。403 表示访问受限，409 表示当前状态或版本冲突，429 表示排队容量不足。

实现位于 Gateway 的客户压缩路由、`CompressionJobs` 任务结算和 Worker 的 `ImageCompression`。将来若要直接从 SKILL 调用，需要一个独立的授权入口，将当前运行环境的身份映射到同一 Gateway 计费与额度流程。
