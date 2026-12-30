# 部署与排障指南（FN NAS / fnOS Docker）

本文介绍如何在飞牛 fnOS 的 Docker 中部署 Linux 网关，并完成 FN Connect 入口、客户端接入与基础排障。示例中的 NAS 地址、用户名、路径和 FN ID 均为占位符，请替换为你自己的实际值。

> 另有新增的飞牛应用（`.fpk`）安装方式，把同一网关封装为应用中心可安装的「FN Tunnel 网关」，见 [`FNOS_APP_INSTALL.md`](FNOS_APP_INSTALL.md)。`linux/` Docker Compose 方式（本文）与飞牛应用方式**二选一**，不要同时运行；二者容器名都是 `fn-tunnel-gateway`、宿主端口都是 `18081`。

> **容器名必须保持为 `fn-tunnel-gateway`。** 不要用 `docker rename` 修改容器名，也不要修改 `linux/compose.yaml` 中的 `container_name`。Windows / Android 客户端登录后会按这个固定名称在飞牛 Docker 中识别容器并读取「快捷访问」入口；容器改名后自动识别会失败，只能手工填写网关入口。

## 1. 准备网关配置

公开仓库不包含可直接启动的 `linux/config/config.json`，但 `config.example.json` 内置一个仅供开箱演示的共享令牌 `fn-tunnel-demo-token`，与 Windows / Android 客户端默认值一致。在 NAS 或本机源码目录中先从模板创建私有配置；生产部署请生成随机令牌替换：

```bash
cd linux
cp config/config.example.json config/config.json
node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
```

编辑 `config/config.json`：

- 为 Windows、Android 分别设置 `device_id`，例如 `dev-windows-01`、`dev-android-01`。
- `authorization.devices[].token` 默认是公开示例令牌 `fn-tunnel-demo-token`；生产部署请替换为每个设备独立的长随机令牌，并把同一令牌填写到对应客户端。
- `authorization.required` 保持 `true`。
- `policy.allowed_targets` 默认放行 RFC1918 内网网段的 TCP/UDP 全部端口；生产建议按实际网段和端口收紧。
- `allow_unsafe_targets` 保持 `false`，除非明确需要访问回环或链路本地地址。

`config.json` 已在 `.gitignore` 中，不要提交、截图或粘贴到公开文档。

## 2. 上传并启动容器

如果在 NAS 上直接拉取源码，可跳过上传。若从本地上传，下面示例使用 SSH 别名 `nas`、部署用户 `nasuser` 和部署目录 `/home/nasuser/deploy`；请按实际 NAS 用户和路径替换：

```powershell
tar --force-local -czf fn-linux.tgz -C <项目根> --exclude=node_modules --exclude=.git linux
scp -O fn-linux.tgz nas:/home/nasuser/deploy/
ssh nas "cd /home/nasuser/deploy && tar xzf fn-linux.tgz"
```

在 NAS 上构建并启动：

```bash
cd /home/nasuser/deploy/linux
NAS_LAN_IP=192.168.1.10 docker compose up -d --build
```

PowerShell 写法：

```powershell
$env:NAS_LAN_IP = '192.168.1.10'
docker compose up -d --build
```

`compose.yaml` 将容器固定为 `fn-tunnel-gateway`，把宿主机 `./config` 只读挂载到 `/app/config`，并以只读根目录、`cap_drop: ALL`、`no-new-privileges` 和 tmpfs `/tmp` 运行。镜像只包含 `config.example.json`，不会把真实令牌打进镜像。

也可以使用 `docker run`，但 `--name` 必须是 `fn-tunnel-gateway`，并挂载你自己的配置目录：

```bash
docker build -t fn-tunnel-gateway:1.0.0 .
docker run -d --name fn-tunnel-gateway --restart unless-stopped \
  -p 192.168.1.10:18081:18081 \
  -v /home/nasuser/deploy/linux/config:/app/config:ro \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  fn-tunnel-gateway:1.0.0
```

## 3. 配置 FN Connect 入口

在飞牛 FN Connect / fnOS 面板中为网关添加映射：

- 目标服务：NAS 的 `18081` 端口。
- 公网 TLS 由 FN Connect 入口终止；不要把 `18081` 明文直接暴露到公网。
- 映射后入口形如 `wss://<Docker 容器 ID>-0.<FN ID>.5ddd.com`。

示例（容器 ID 和 FN ID 均为占位符）：

```text
wss://abcdef123456-0.example-fn-id.5ddd.com
```

客户端登录飞牛后会自动打开 Docker、识别 `fn-tunnel-gateway` 容器并读取「快捷访问」入口；自动识别失败时，可在客户端「网关连接」中手工填写该 `wss://` 地址，路径保持 `/wisp/`。

## 4. 验证

在 NAS 或同一内网机器上验证（把 `192.168.1.10` 换成你的 NAS 局域网 IP）：

```bash
curl http://192.168.1.10:18081/healthz
curl http://192.168.1.10:18081/readyz
docker logs --tail 50 fn-tunnel-gateway
```

预期返回：

```json
{"status":"ok"}
{"status":"ready"}
```

客户端通过外网 FN Connect 入口连接后，状态应显示 `READY` 或「已连接」。注意：客户端有内网保护，检测到网关入口与当前设备处于同一局域网，或分流路由与本机网段重叠时，会拒绝启动隧道并提示「已经在内网，不能启动隧道服务」；这是设计行为。外网验证请使用 FN Connect 入口或不同网段环境。

## 5. 日常运维

```bash
ssh nas "docker logs --tail 50 fn-tunnel-gateway"
ssh nas "docker restart fn-tunnel-gateway"
ssh nas "docker compose pull && docker compose up -d"
```

更新配置后，修改 `linux/config/config.json` 并重启容器；如果设备令牌变更，需要同步更新对应 Windows / Android 客户端。若客户端收到 401 或 403，优先检查：

1. 客户端令牌是否与网关 `authorization.devices[].token` 完全一致；
2. FN Connect 登录会话或 Cookie 是否过期，重新打开登录页登录；
3. 网关入口、路径 `/wisp/` 和 FN Connect 映射是否正确；
4. 容器名是否仍为 `fn-tunnel-gateway`，飞牛 Docker 中的「快捷访问」是否能正常打开。

## 6. 公开部署检查清单

- [ ] 已从 `config.example.json` 创建 `config.json`，且没有把真实令牌提交到 Git。
- [ ] 生产网关不使用公开示例令牌 `fn-tunnel-demo-token`；每个客户端使用独立随机令牌，并与网关 `authorization.devices[].token` 同步。
- [ ] `allowed_targets` 只放通需要的内网网段和端口。
- [ ] FN Connect 映射使用 HTTPS/WSS，`18081` 未直接暴露到公网。
- [ ] 容器名保持 `fn-tunnel-gateway`。
- [ ] Windows / Android 客户端填写的是自己网关的入口和令牌，而不是他人的 FN ID、容器 ID 或 NAS IP。
