# SG_TX 运维变更单 · 为 CodexCH 前台静态资源启用 gzip

## 前因后果

请处理 **SG_TX** 的 CodexCH 前台登录页冷启动缓慢。上一轮 **Q-261219-1** 加了纯静态对照页 `/testtest.html`。SG_TX 服务器本机的首页和静态页首字节均约 1–2 毫秒。Windows 上用 Chrome 禁用缓存，从同一个 SG_TX 公网 HTTPS 入口两次打开首页，HTML 分别在 **0.238 秒**、**0.203 秒**到达，入口 JS 分别在 **6.115 秒**、**12.948 秒**下载完，登录页分别在约 **6.8 秒**、**13.5 秒**可见。入口 JS 和 CSS 实际传输了完整的 **1,569,404 B**、**430,929 B**，两种资源均无 `Content-Encoding`。

本轮 **Q-261219-2** 查到，SG_TX 当前由 **Nginx 直接监听 443**，前台域名转发到 `127.0.0.1:3210`，后台域名转发到 `127.0.0.1:3211`。这台机器未监听 8443。8443 是对照环境 SG_TEST 的中转端口。SG_TX 主配置已有 `gzip on;`，但生效的前台站点没有为 `text/javascript` 和 `text/css` 配置 `gzip_types`。原公网入口和本机 Nginx 443 上的实际 GET 都复现了未压缩。`mime.types` 定义文件类型，实际的 `Content-Type` 由反代响应带回，gzip 仍须覆盖这些 MIME。SG_TEST 公网响应由 Cloudflare 返回 gzip，只作为压缩传输的对照。

同一轮在 SG_TX 上使用临时回环 Nginx 实例代理同一份资源，补齐类型后，入口 JS 的传输量从 **1,569,404 B 降至 611,495 B**，CSS 从 **430,929 B 降至 85,260 B**。两种 gzip 响应解压后与 identity 内容逐字节一致。现网变更前，从 Windows 直接访问原公网 HTTPS，三次完整 JS 下载的中位数为 **8.94 秒**，三次 Chrome 冷启动登录页可见时间的中位数为 **13.94 秒**。

## 请执行

1. 用管理员身份检查 `nginx -T`，定位 **当前 CodexCH 公网前台域名**匹配的 HTTPS `server` 及 `/assets/` 实际使用的 `location`。确认该站点转发到 `127.0.0.1:3210`。检查是否有局部 `gzip off` 或 `gzip_types` 覆盖。若配置是软链接，编辑其实际源文件。在 Nginx include 范围之外保留原配置备份。
2. 仅调整这个前台站点的压缩设置。可在有效的 HTTPS `server` 中明确写入以下设置。如果有效 `location` 自身覆盖了 gzip 配置，请修改该处的现有配置。合并同级已有指令，避免重复定义。

   ```nginx
   gzip on;
   gzip_vary on;
   gzip_types text/css text/javascript application/javascript;
   ```

3. 先运行 `nginx -t`，通过后用 `systemctl reload nginx` 平滑重载。校验失败时恢复原文件。重载后公网健康检查失败时，也恢复原文件，再校验和重载。保留原前台和后台域名、443 监听、证书、HTTP 跳转、HSTS、WebSocket、上传限额及反代端口。后台站点、其他站点、Xray、缓存、业务服务及数据库不在本次变更范围内。
4. 从 **现有 HTTPS 公网前台域名**请求首页，取本版本实际引用的入口 JS 与 CSS。分别用 GET 验证 `Accept-Encoding: gzip` 和 `Accept-Encoding: identity`。gzip 请求应返回 HTTP 200、对应的 `Content-Type`、`Content-Encoding: gzip` 和 `Vary: Accept-Encoding`。identity 请求也应返回 200，传输未压缩的同一资源。确认前台首页和 `/api/bootstrap` 正常，并核对后台现有入口正常。公网验收使用原域名的正常证书校验。

可按下列方式验证单个入口资源，将示例域名和资源文件名替换为实际值。

```bash
url='https://front.example.com/assets/index-实际文件名.js'
for encoding in gzip identity; do
    curl --noproxy '*' --compressed --fail --silent --show-error \
        --connect-timeout 5 --max-time 45 \
        -H "Accept-Encoding: $encoding" -H 'Cache-Control: no-cache' \
        -D - -o /dev/null \
        -w "encoding=$encoding status=%{http_code} bytes=%{size_download} total_s=%{time_total}\n" \
        "$url"
done
```

请回复改动的站点配置路径、`nginx -t` 和重载结果，以及公网 JS、CSS 的状态码、编码、传输字节数和耗时。回报使用脱敏结果。改动后的首屏复测从原 Windows 测试机执行，使用同一公网入口、同一版本的静态资源和相同的冷缓存条件。
