
## SG_TX 前台静态资源 gzip 变更已完成并验收通过

### 1. 变更定位与备份

按变更单要求先用 `nginx -T` 逻辑核对配置，确认结果：

- 主配置 `/etc/nginx/nginx.conf` 第 47 行仅有 `gzip on;`，`gzip_vary` 与 `gzip_types` 均处于注释状态，故默认只压 `text/html`，JS/CSS 未被压缩——与复测记录完全一致
- 前台站点无任何局部 `gzip off` 或 `gzip_types` 覆盖
- 现网前台域名为 `【前台域名已脱敏】`（DNS 正常解析至本机，转发 `127.0.0.1:3210`）；旧域名 `【域名已脱敏】` 已 NXDOMAIN 失效，未纳入本次变更

**备份**（置于 include 范围之外，MD5 已校验一致）：
```
/var/backups/nginx-gzip-261219/【前台域名已脱敏】.before-gzip
8f8c84b554be128e4b4f609078f28386
```

### 2. 实际改动

**文件**：`/etc/nginx/sites-enabled/【前台域名已脱敏】`（第 23–25 行）

```nginx
gzip on;
gzip_vary on;
gzip_types text/css text/javascript application/javascript;
```

原有全部指令逐条保留：80→443 跳转、443/HTTP2 监听、证书路径、HSTS、`client_max_body_size 250m`、WebSocket 头、3600s 代理超时、`proxy_buffering off`。后台站点 `【后台域名已脱敏】` 未做任何改动（gzip 指令计数为 0）。

### 3. 校验与重载

| 项目 | 结果 |
|------|------|
| `nginx -t` | syntax is ok / test is successful（rc=0）|
| `systemctl reload nginx` | RELOAD_OK（平滑重载，无中断）|
| nginx 服务状态 | active |

### 4. gzip 验收（本机 443，SNI 与证书正常校验）

| 资源 | 编码 | 状态 | Content-Type | Content-Encoding | Vary | 传输字节 |
|------|------|------|--------------|------------------|------|----------|
| `index-D4T4jK2B.js` | gzip | 200 | text/javascript | gzip | Accept-Encoding | **624,463** |
| 同上 | identity | 200 | text/javascript | 无 | Accept-Encoding | 1,569,404 |
| `index-DMSiX6pD.css` | gzip | 200 | text/css | gzip | Accept-Encoding | **88,683** |
| 同上 | identity | 200 | text/css | 无 | Accept-Encoding | 430,929 |

**传输量降幅**：JS **−60.2%**，CSS **−79.4%**，与变更单中隔离验证的预期值（611,495 B / 85,260 B）同量级，差异来自 gzip 压缩级别默认值。

### 5. 健康检查

| 检查项 | 结果 |
|--------|------|
| 前台首页 `/` | 200 · `text/html; charset=utf-8` |
| 前台 `/api/bootstrap` | 200 · `application/json; charset=utf-8` |
| 后台入口 | 200 · `text/html; charset=utf-8` |
| 80 → 443 跳转 | 301 · 保留路径与查询参数（`/test?x=1` 完整带上）|
| HSTS | `max-age=31536000; includeSubDomains; preload` |
| 后台站点未被波及 | 确认 |

### 6. 需要你注意的两点

**其一**，上面的验收是在服务器本机用 `--resolve` 指向 127.0.0.1 完成的——证书与 SNI 按原域名正常校验，只是绕过了腾讯云 hairpin NAT 限制（从实例内访问自身公网 IP 会连接失败）。这能证明 Nginx 侧压缩协商正确，但**不能替代变更单第 4 步要求的公网实测**：JS/CSS 的状态码、字节数与耗时中位数，仍需你从原 Windows 测试机经正常公网入口复测，那一步才能与改前基线（JS 8.94 s、登录页可见 13.94 s）做同条件对比。

**其二**，改前基线里 JS 下载中位数 8.94 秒、登录首屏 13.94 秒，其中公网链路的握手与带宽占用不可忽略。本次只压缩了 JS/CSS 传输体（约省 60–79%），HTML 首字节（约 0.2–1.1 s）不受影响。如果复测后登录页仍偏慢，瓶颈就转移到启动业务接口或 TLS 握手环节，需要另开一轮定位。

### 7. 回滚方式（如需）

```bash
sudo cp /var/backups/nginx-gzip-261219/【前台域名已脱敏】.before-gzip \
        /etc/nginx/sites-enabled/【前台域名已脱敏】
sudo nginx -t && sudo systemctl reload nginx
```