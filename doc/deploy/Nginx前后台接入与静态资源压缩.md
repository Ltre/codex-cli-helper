# CodexCH 的 Nginx 接入与静态资源压缩

本文适用于 CodexCH 前台与管理员后台。站点示例使用占位域名，证书路径随站点填写。实际接入可以是 Nginx 直接收公网 HTTPS，也可以由既有入口代理把 TLS 接到 Nginx。2026-12-19 核对时，SG_TX 采用前一种方式，Nginx 监听公网 443。SG_TEST 的 Xray 接收 443，Nginx 有回环 8443 监听，公网主线路还经过 Cloudflare。诊断压缩、缓存和证书时，以实际入口的响应以及对应的源站配置为准。

## 必要配置

| 项目 | 要求与用途 |
| --- | --- |
| 前后台入口 | 为前台和后台分别配置域名与独立站点文件。每个入口的页面、API 和 WebSocket 使用该入口的原域名。前台反代 `http://127.0.0.1:3210`，后台反代 `http://127.0.0.1:3211`。Gateway 继续监听回环。 |
| HTTP 转 HTTPS | 在公网 HTTP 入口把本站域名重定向至对应 HTTPS 域名，保留路径和查询参数。采用 ACME HTTP-01 的站点，按签发工具要求先单独处理 `/.well-known/acme-challenge/`。已有公网入口接管跳转时沿用其流程。 |
| HTTPS 与证书 | 为实际入口域名配置匹配的完整证书链和私钥。续期后校验配置并重载。TLS 在 Nginx 终止时建议 TLS 1.2 和 1.3，公网 443 已由入口代理占用时，Nginx 使用与该入口约定的监听地址和端口。 |
| HSTS | 在实际 HTTPS 入口返回 `Strict-Transport-Security`。确认域名的 HTTPS 和续期可用后设定 `max-age`。错误响应也应携带 HSTS，可使用 `add_header ... always`。只有全部相关子域都长期使用 HTTPS 时才扩大到 `includeSubDomains`，再按适用条件评估 `preload`。 |
| WebSocket 与长连接 | 代理上游采用 HTTP/1.1，显式转发 `Upgrade`，并以 `map` 生成对应的 `Connection` 值。保留 `/socket.io/` 的 WebSocket 和 HTTP 轮询请求、查询参数与 Cookie。普通 HTTP 请求使用正常的持久连接策略。 |
| 请求头和来源 | 保留原入口 `Host` 与外部 HTTPS 协议。发送 `X-Forwarded-Proto`，再按信任边界设置 `X-Real-IP`、`X-Forwarded-For`。公网直连时覆盖客户端自带的转发 IP 头。CDN 或上级代理终止连接时，仅从已知可信节点恢复真实 IP。Gateway 的代理信任限制在 `127.0.0.1`，应由本机代理传入整理后的可信地址。 |
| 上传 | 本系统部署标准为 `client_max_body_size 250m;`，应在每个相关公网代理层核对。此值是 Nginx 对单个 HTTP 请求体的上限。前台分片通常每次 2 MiB，Web 单个文件上限为 50,000,000 字节，桌面协议和其他 API 仍按各自应用端校验执行。 |
| 保留 API 边界 | HTML 入口应保留上游的 `Cache-Control: no-store`，含身份接口应保留 `private, no-store`。代理层须保留 Cookie、CSRF、Origin、请求体和上游状态码。避免向公网开放 Gateway 的环回端口，管理员首次 TOTP 绑定继续走既有 SSH 隧道。 |

参考 [Nginx WebSocket 代理](https://nginx.org/en/docs/http/websocket.html)、[反向代理指令](https://nginx.org/en/docs/http/ngx_http_proxy_module.html)、[真实 IP 模块](https://nginx.org/en/docs/http/ngx_http_realip_module.html)、[TLS 模块](https://nginx.org/en/docs/http/ngx_http_ssl_module.html)与 [HSTS 配置](https://blog.nginx.org/blog/http-strict-transport-security-hsts-and-nginx)。

## 推荐配置

| 项目 | 建议与适用范围 |
| --- | --- |
| 代理连接超时 | 同机回环上游可用 `proxy_connect_timeout 10s;`。SG_TEST 项目站点使用 10 秒，SG_TX 当前使用 60 秒。连接超时只约束代理连接上游的阶段。 |
| 代理读写超时 | 有 WebSocket 的位置可参考现网保留 `proxy_read_timeout 3600s;`、`proxy_send_timeout 3600s;`，结合心跳和实际任务时长复测。两项衡量相邻读写之间的间隔。构建、上传和上游程序也各有独立超时。 |
| 流式响应 | 终端和流式事件所在的代理位置须验证分段及时到达。有代理缓冲导致集中返回的证据时，可在对应位置使用 `proxy_buffering off;`。上传请求体默认仍可缓冲，按分片链路与磁盘容量决定是否在专门位置关闭 `proxy_request_buffering`。 |
| 静态资源压缩 | 在实际返回 JS、CSS 的层启用 gzip，显式包含 `text/css`、`text/javascript`、`application/javascript`。根据实际资源再评估 SVG 等公开文本类型。当前 Gateway 返回 JS 为 `text/javascript`、CSS 为 `text/css`。`gzip_vary on;` 为客户端和代理标明 `Accept-Encoding` 协商。保留已压缩媒体和带身份的动态响应的现有行为。 |
| gzip 验收 | 对原 HTTPS 公网入口的实际入口 JS、CSS 发 GET，分别指定 `Accept-Encoding: gzip` 与 `identity`。检查 200、`Content-Type`、gzip 请求的 `Content-Encoding: gzip` 与 `Vary: Accept-Encoding`，对比实际收到的传输字节。冷缓存浏览器禁用缓存，记录 HTML 首字节、JS 完成、首次内容绘制和登录界面可见时间。 |
| 配置发布 | 更新前备份有效站点文件，备份放在 include 范围之外。先运行 `nginx -t`，成功后平滑重载；随后验证原域名的前台、后台、压缩协商和实时请求。 |

参考 [Nginx gzip 模块](https://nginx.org/en/docs/http/ngx_http_gzip_module.html)、[请求体上限](https://nginx.org/en/docs/http/ngx_http_core_module.html#client_max_body_size)与 [平滑重载](https://nginx.org/en/docs/control.html)。

## 可选配置

- **上游连接池与公网 HTTP/2。** 可按入口性能测试启用。应继续支持浏览器经 HTTP/1.1 发起的 WebSocket Upgrade。公网 HTTP/2 与回环上游 HTTP/1.1 各自配置。
- **Xray、CDN 或其他入口代理。** 由 443 入口转到回环 8443 时，应确认 TLS 的实际终止位置、SNI、Host 和证书对应关系。真实 IP 若由 PROXY protocol 提供，须在发送方和接收方同时配置，并把该监听留给受信任的入口链路。
- **静态缓存与预压缩。** Gateway 仅给识别为已发布且带内容哈希的 `/assets/` 资源声明长期缓存。代理和 CDN 保留该响应指令及 `Vary: Accept-Encoding`。HTML、身份 API、余额、授权文件、上传、支付凭证及媒体权限继续按应用层约定处理。旧版本资源留存与 `gzip_static` 可独立评估。见[缓存与变更事件登记](../research/缓存与变更事件登记.md)。

## 配置片段

在 `http` 上下文只配置一份 Upgrade 映射。

```nginx
map $http_upgrade $codex_connection_upgrade {
    default upgrade;
    ''      '';
}
```

以下是公网直连且由 Nginx 终止 TLS 的前台示例。后台以独立站点文件使用相同结构，更换域名和证书，转发目标改为 `127.0.0.1:3211`。已有 CDN 时结合可信节点设置真实 IP。已有外部转发时由实际拓扑决定 `listen`。

```nginx
server {
    listen 80;
    server_name front.example.com;
    return 301 https://front.example.com$request_uri;
}

server {
    listen 443 ssl;
    server_name front.example.com;
    ssl_certificate /etc/letsencrypt/live/front.example.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/front.example.com/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;
    add_header Strict-Transport-Security "max-age=31536000" always;

    client_max_body_size 250m;
    gzip on;
    gzip_vary on;
    gzip_types text/css text/javascript application/javascript;

    location / {
        proxy_pass http://127.0.0.1:3210;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $codex_connection_upgrade;
        proxy_connect_timeout 10s;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
    }
}
```

仅对经过 TLS 终止层的实际入口执行公网验收。日常应用发布账号只拥有项目服务的有限权限，改站点文件和重载 Nginx 由服务器管理员负责。SG_TX 本次具体变更见 [gzip 运维提示词](../../prompt/SG_TX静态资源gzip运维提示词-261219.md)。
