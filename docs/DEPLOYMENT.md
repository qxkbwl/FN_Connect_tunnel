# 部署与联调记录（FN NAS）

本文记录 Linux 网关部署到 FN NAS（`ssh nas`，宿主 192.168.1.10）的步骤与真实验证证据。

## 1. 上传工程

```powershell
# 本地打包（排除 node_modules）
tar --force-local -czf fn-linux.tgz -C <项目根> --exclude=node_modules --exclude=.git linux
# fn 的 scp 不支持 sftp 子系统，必须用旧协议 -O
scp -O fn-linux.tgz nas:/home/nasuser/deploy/
ssh nas "cd /home/nasuser/deploy && tar xzf fn-linux.tgz"
```

## 2. 配置

`/home/nasuser/deploy/linux/config/config.json`（测试用，令牌仅用于联调）：

- `listen`: `0.0.0.0:18081`，`path`: `/wisp/`
- 设备 `win-test-01`，令牌 `test-token-please-change-123456`
- `allowed_targets`: `192.168.1.10` 的 `14623/22/3389`（14623 是该 NAS 的 SSH 端口）
- `allow_unsafe_targets`: `false`

## 3. 构建与启动（fn 上）

```bash
cd /home/nasuser/deploy/linux
docker build -t fn-tunnel-gateway:0.1.0 .
docker run -d --name fn-tunnel-gateway --restart unless-stopped \
  -p 192.168.1.10:18081:18081 \
  -v /home/nasuser/deploy/linux/config:/app/config:ro \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  fn-tunnel-gateway:0.1.0
```

说明：fn 上 Docker Hub 直连不可用，但本机已有 `node:20-alpine` 镜像，且 npm registry 可达，因此 `docker build` 可以正常完成。

## 4. 验证证据（2026-12-22，Windows 侧实测）

健康检查（`curl.exe http://192.168.1.10:18081/...`）：

```
/healthz -> {"status":"ok"}
/readyz  -> {"status":"ready"}
```

Windows 客户端连接 `ws://192.168.1.10:18081/wisp/` 后，控制接口 `/api/status`：

```json
{"state":"READY","streams":0,"stats":{"txBytes":0,"rxBytes":0}, ...}
```

经本地 SOCKS5（127.0.0.1:1080）访问 NAS SSH：

```
greeting method: 0
connect reply: 5 rep= 0
ssh banner: SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u10
```

端口映射（127.0.0.1:13389 → 192.168.1.10:14623）：

```
port-forward banner: SSH-2.0-OpenSSH_9.2p1 Debian-2+deb12u10
```

ACL 拒绝（未授权端口 9999）：

```
connect reply: 5 rep= 2   # NOT_ALLOWED
```

## 5. 运维

```bash
ssh nas "docker logs --tail 50 fn-tunnel-gateway"
ssh nas "docker restart fn-tunnel-gateway"
ssh nas "docker rm -f fn-tunnel-gateway"   # 停止并删除
```

## 6. 待办

- FN Connect 外部 HTTPS 入口需要用户自己的 FN Connect 应用域名并在 fnOS 里配置映射到 18081，Windows 客户端把 `entryUrl` 改成 `wss://<应用域名>` 即可（`ws://` 只用于局域网直连测试）。
- 设备令牌目前由用户手动配置；FN 账号授权的真实接口尚未确认，客户端登录页只是打开 FN Connect 入口（`https://5ddd.com/example-fn-id`）的 WebView 占位。
