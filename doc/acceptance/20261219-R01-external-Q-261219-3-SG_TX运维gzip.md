# Q-261219-3 · SG_TX gzip 运维反馈

来源为用户提交的 [SG_TX 运维处理记录](../../prompt/%5Bre%5DSG_TX静态资源gzip运维处理-261219.md)，2026-12-19（UTC+08:00）记录，原操作精确时间和运维身份未提供。对象是正在部署的 SG_TX Nginx 前台站点，资源版本为 `index-D4T4jK2B.js`、`index-DMSiX6pD.css`。该反馈接续 [Q-261219-2 改前基线](20261219-R01-auto-Q-261219-2-Nginx压缩复测.md)。

| 运维核对项 | 运维报告结果 |
| --- | --- |
| 生效站点配置、备份及语法校验 | PASS。HTTPS 前台站点补齐 `gzip on`、`gzip_vary on` 与三种 MIME。赋值范围为该站点，备份在 include 外。`nginx -t` 返回 0。 |
| Nginx 重载 | PASS。运维反馈平滑重载成功，服务 active。 |
| 服务器本机 TLS 响应 | PASS。原域名和 SNI，回环 443。两种资源 gzip 与 identity 均为 200，并返回 `Vary: Accept-Encoding`。JS 624,463 B、CSS 88,683 B 为 gzip 实际传输量。 |
| 前后台健康、跳转和证书 | PASS。前台首页、bootstrap、后台入口均为 200；HTTP 跳转保留路径和查询参数；公网域名证书校验有效。 |
| 同 Windows 原 HTTPS 公网对比 | 运维环节未执行。见独立的[本轮公网复测记录](20261219-R01-auto-Q-261219-3-SG_TX公网复测与蓝玻璃.md)。 |

结论与反馈保留为运维证据。Windows 独立复测用原公网入口，对同版本资源和浏览器冷缓存再采样。
