# 部署与排障指南（FN NAS / fnOS Docker）

本文介绍如何在飞牛 fnOS 的 Docker 中部署 Linux 网关，并完成 FN Connect 入口、客户端接入与基础排障。示例中的 NAS 地址、用户名、路径和 FN ID 均为占位符，请替换为你自己的实际值。

> 另有新增的飞牛应用（`.fpk`）安装方式，把同一网关封装为应用中心可安装的「FN Tunnel 网关」，见 [`FNOS_APP_INSTALL.md`](FNOS_APP_INSTALL.md)。`linux/` Docker Compose 方式（本文）与飞牛应用方式**二选一**，不要同时运行；二者容器名都是 `fn-tunnel-gateway`、宿主端口都是 `18081`。

> **容器名必须保持为 `fn-tunnel-gateway`。** 不要用 `docker rename` 修改容器名，也不要修改 `linux/compose.yaml` 中的 `container_name`。Windows / Android 客户端登录后会按这个固定名称在飞牛 Docker 中识别容器并读取「快捷访问」入口；容器改名后自动识别会失败，只能手工填写网关入口。

## 1. 准备网关配置与首次安全设置

公开仓库不包含可直接启动的 `linux/config/config.json`。请从模板创建私有配置：

```bash
cd linux
cp config/config.example.json config/config.json
```

模板默认值（安全优先）：

- `listen`：`0.0.0.0:18081`（仅容器内监听；Compose 绑定 `${NAS_LAN_IP:-127.0.0.1}:18081`）
- `path`：`/wisp/`
- `authorization.required`：`true`
- `authorization.devices[]`：**空数组**——没有任何默认或公开示例设备令牌；旧的公开示例令牌会被网关拒绝
- `policy.allowed_targets[]`：**空数组**——默认拒绝所有内网目标；只有明确配置的目标网段与端口才放行
- `policy.allow_unsafe_targets`：`false`（除非明确需要访问回环/链路本地地址）

**首次安全设置（必须）**：容器启动后处于待设置状态（`/readyz` 返回 `503 {"status":"setup_required"}`，隧道不可用）。请在浏览器打开 `http://<NAS LAN IP>:18081/`：

1. 设置独立访问密钥（至少 16 位；留空自动生成随机密钥；禁止公开示例值），或手动输入自己的随机密钥；
2. 按需填写允许访问的目标网段（IP/CIDR，每行或逗号分隔）与 TCP/UDP 端口（逗号分隔或 `all`；留空表示不允许该协议）。默认不填写则拒绝所有内网目标；不要填写 `0.0.0.0/0` 或 `::/0`；
3. 点击「完成首次设置并锁定」。密钥只显示一次，请立即保存到安全位置并填入 Windows / Android 客户端；设置成功后页面锁定，网页不再提供修改密钥或策略的入口；
4. 后续如确需调整（增加设备、调整目标范围），用 SSH 以 root 编辑 `config/config.json` 并重启容器。首次设置后该文件权限为 `600`（属主为容器内 `node` 用户）；请先备份。

`config.json` 已在 `.gitignore` 中，不要提交、截图或粘贴到公开文档。首次设置完成前请勿把 `18081` 端口暴露到公网或开放给不可信网络。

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

`compose.yaml` 将容器固定为 `fn-tunnel-gateway`，把宿主机 `./config` 读写挂载到 `/app/config`（首次设置需写回密钥与策略；容器仍是只读根目录、`cap_drop: ALL`、`no-new-privileges` 和 tmpfs `/tmp`），镜像只包含 `config.example.json`，不会打包真实密钥或私有配置。宿主机 `./config` 目录需对容器内 `node` 用户（UID 1000）可写（如 `sudo chown -R 1000:1000 config` 或按你的部署 UID 调整）。

也可以使用 `docker run`，但 `--name` 必须是 `fn-tunnel-gateway`，并挂载你自己的配置目录：

```bash
docker build -t fn-tunnel-gateway:1.0.0 .
docker run -d --name fn-tunnel-gateway --restart unless-stopped \
  -p 192.168.1.10:18081:18081 \
  -v /home/nasuser/deploy/linux/config:/app/config:rw \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  fn-tunnel-gateway:1.0.0
```

## 3. 首次安全设置与开放端口

在配置 FN Connect 映射之前先完成网关首次安全设置：

1. 确认 `curl http://192.168.1.10:18081/healthz` 返回 `{"status":"ok"}`，`readyz` 返回 `503 setup_required`；
2. 浏览器打开 `http://192.168.1.10:18081/`，按第 1 节填写独立密钥与允许访问的目标范围并提交；
3. 记录页面只显示一次的访问密钥，确认 `readyz` 变为 `{"status":"ready"}`；刷新页面应显示已锁定状态页，无密钥/策略设置入口。

页面会明确提示：请在飞牛 FN Connect「快捷访问」/防火墙中开放或映射 `18081` 端口，不要将 `18081` 直接暴露到公网；首次设置完成前请勿开放端口。若你希望网关只在本机监听，可在部署前把 `config/config.json` 的 `listen` 改为 `127.0.0.1:18081` 并配合本机反向代理，但飞牛 Docker 的 FN Connect 访问通常需要按官方方式映射宿主端口。

## 4. 配置 FN Connect 入口

在飞牛 FN Connect / fnOS 面板中为网关添加映射：

- 目标服务：NAS 的 `18081` 端口。
- 公网 TLS 由 FN Connect 入口终止；不要把 `18081` 明文直接暴露到公网。
- 映射后入口形如 `wss://<Docker 容器 ID>-0.<FN ID>.5ddd.com`。

示例（容器 ID 和 FN ID 均为占位符）：

```text
wss://abcdef123456-0.example-fn-id.5ddd.com
```

客户端登录飞牛后会自动打开 Docker、识别 `fn-tunnel-gateway` 容器并读取「快捷访问」入口；自动识别失败时，可在客户端「网关连接」中手工填写该 `wss://` 地址，路径保持 `/wisp/`。

## 5. 验证

在 NAS 或同一内网机器上验证（把 `192.168.1.10` 换成你的 NAS 局域网 IP）：

```bash
curl http://192.168.1.10:18081/healthz
curl http://192.168.1.10:18081/readyz
docker logs --tail 50 fn-tunnel-gateway
```

预期返回：

```json
{"status":"ok"}
{"status":"ready"}   # 首次设置完成后；设置前为 {"status":"setup_required"}（HTTP 503）
```

使用刚设置的访问密钥、确认 Windows / Android 客户端已填写同一密钥；有效密钥连接后状态应为 `READY` /「已连接」，无效密钥/旧公开示例令牌会被网关拒绝（HTTP 403）。

客户端通过外网 FN Connect 入口连接后，状态应显示 `READY` 或「已连接」。注意：客户端有内网保护，检测到网关入口与当前设备处于同一局域网，或分流路由与本机网段重叠时，会拒绝启动隧道并提示「已经在内网，不能启动隧道服务」；这是设计行为。外网验证请使用 FN Connect 入口或不同网段环境。

## 6. 日常运维

```bash
ssh nas "docker logs --tail 50 fn-tunnel-gateway"
ssh nas "docker restart fn-tunnel-gateway"
ssh nas "docker compose pull && docker compose up -d"
```

首次设置后网页入口已锁定；后续更新配置需通过 SSH 以 root 编辑 `linux/config/config.json` 并重启容器（文件权限 600，属主为容器内 `node` 用户；修改后确保仍可被容器用户读取）。如果设备密钥变更，需要同步更新对应 Windows / Android 客户端。若客户端收到 401 或 403，优先检查：

1. 客户端令牌是否与首次设置页设置的密钥（或 `authorization.devices[].token`）完全一致；是否误用了已停用的公开示例令牌或过短/带空白的值；
2. FN Connect 登录会话或 Cookie 是否过期，重新打开登录页登录；
3. 网关入口、路径 `/wisp/` 和 FN Connect 映射是否正确；
4. 容器名是否仍为 `fn-tunnel-gateway`，飞牛 Docker 中的「快捷访问」是否能正常打开。

## 7. 公开部署检查清单

- [ ] 已从 `config.example.json` 创建 `config.json`，且没有把真实令牌提交到 Git。
- [ ] 已通过首次安全设置页设置独立随机访问密钥（≥16 位）；未使用任何公开示例/默认令牌（旧公开示例令牌会被网关拒绝），客户端已填写该密钥。
- [ ] 已按需明确配置 `allowed_targets`（默认空即拒绝全部内网目标）；没有填写 `0.0.0.0/0`、`::/0` 或过宽网段/端口；`allow_unsafe_targets=false`。
- [ ] 已确认首次设置后 `readyz` 返回 `ready`、`/` 显示已锁定状态页且不再提供密钥/策略修改入口；首次设置完成前未开放端口。
- [ ] FN Connect 映射使用 HTTPS/WSS，`18081` 未直接暴露到公网。
- [ ] 首次设置完成后 `config.json` 权限为 600，且已备份到安全位置。
- [ ] 容器名保持 `fn-tunnel-gateway`。
- [ ] Windows / Android 客户端填写的是自己网关的入口和令牌，而不是他人的 FN ID、容器 ID 或 NAS IP。
