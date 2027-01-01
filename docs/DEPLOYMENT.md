# 部署与排障指南（FN NAS / fnOS Docker）

本文介绍如何在飞牛 fnOS 的 Docker 中部署独立 Linux 网关（`linux/`），并完成首次设置、对外网关端口映射、客户端接入与基础排障。示例中的 NAS 地址、用户名、路径和 FN ID 均为占位符，请替换为你自己的实际值。

> 另有飞牛应用（`.fpk`）安装方式，把同一网关封装为应用中心可安装的「FN Tunnel 网关」，见 [`FNOS_APP_INSTALL.md`](FNOS_APP_INSTALL.md)。`linux/` Docker Compose 方式（本文）与飞牛应用方式**二选一**，不要同时运行；二者容器名都是 `fn-tunnel-gateway`，都会占用宿主机 `18081` 与容器名。
>
> **1.0.10 架构变更：** `18081` 仅绑定 NAS 本机 `127.0.0.1`，只用于首次设置/管理（本机或 SSH 隧道访问），不对外提供隧道；首次设置页新增「对外网关端口」（1024–65535，不能为 18081），设置后该端口在 `0.0.0.0` 监听，对外提供 `/wisp/` 隧道。设置后锁定；忘记/修改密钥或端口，飞牛应用只能卸载重装（卸载清除配置），独立 `linux/` 部署删除 `config.json` 后重启重新设置。因 Docker 创建时固定的 `ports` 无法支持回环管理 + 运行时选择外部端口，Compose 改为 `network_mode: host`。
>
> **容器名必须保持为 `fn-tunnel-gateway`。** 不要用 `docker rename` 修改容器名，也不要修改 `linux/compose.yaml` 中的 `container_name`。1.0.10 起客户端不再能通过 Docker「快捷访问」18081 自动发现网关，需在客户端「网关连接」→「隧道入口」手工填写对外端口入口。

## 1. 准备网关配置

公开仓库不包含可直接启动的 `linux/config/config.json`。请从模板创建私有配置：

```bash
cd linux
cp config/config.example.json config/config.json
```

模板默认值（安全优先）：

- `listen`：`127.0.0.1:18081`（仅本机管理/首次设置；旧配置的 `0.0.0.0:18081` 会自动迁移为回环）
- `gateway.port`：`0`（未设置；首次设置页填写对外网关端口，1024–65535，不能是 18081）
- `path`：`/wisp/`
- `authorization.required`：`true`
- `authorization.devices[]`：**空数组**——没有任何默认或公开示例设备令牌；旧的公开示例令牌会被网关拒绝
- `policy.allowed_targets[]`：**空数组**——默认拒绝所有内网目标；只有明确配置的目标网段与端口才放行
- `policy.allow_unsafe_targets`：`false`（除非明确需要访问回环/链路本地地址）

**首次设置（必须）**：容器启动后处于待设置状态（`/readyz` 返回 `503 {"status":"setup_required"}`，没有对外监听）。管理页只在 `127.0.0.1:18081` 提供，请通过 NAS 本机或 SSH 隧道打开（例如 `ssh -L 18081:127.0.0.1:18081 nas`，或使用 `tools/ssh-management-tunnel.mjs`）：

1. 设置独立访问密钥（至少 16 位；留空自动生成随机密钥；禁止公开示例值），或手动输入自己的随机密钥；
2. 填写**对外网关端口**（1024–65535，宿主机上未被占用，且不能是 18081）；端口被占用或无法绑定时会拒绝并保持配置不变，可换一个端口重试；
3. 按需填写允许访问的目标网段（IP/CIDR，每行或逗号分隔）与 TCP/UDP 端口：每个协议默认选择「全部端口（all）」，选择「自定义端口」后才显示输入框填写逗号分隔端口；默认不填写目标则拒绝所有内网目标；不要填写 `0.0.0.0/0` 或 `::/0`；
4. 点击「完成首次设置并锁定」。密钥只显示一次，请立即保存并填入 Windows / Android 客户端；设置成功后页面锁定，网页不再提供修改密钥、端口或策略的入口；
5. 忘记密钥/对外端口或需要修改：独立 `linux/` 部署停止并删除 `config/config.json`（先备份）后重启即可重新首次设置；飞牛应用请卸载重装。`config.json` 首次设置后权限为 `600`，属主为容器内 `node` 用户。

`config.json` 已在 `.gitignore` 中，不要提交、截图或粘贴到公开文档。首次设置完成前不要开放对外端口，也不要把 `18081` 或对外端口在无保护状态下暴露到公网。

## 2. 上传并启动容器

如果在 NAS 上直接拉取源码，可跳过上传。若从本地上传，下面示例使用 SSH 别名 `nas`、部署用户 `nasuser` 和部署目录 `/home/nasuser/deploy`；请按实际 NAS 用户和路径替换：

```powershell
tar --force-local -czf fn-linux.tgz -C <项目根> --exclude=node_modules --exclude=.git linux
scp -O fn-linux.tgz nas:/home/nasuser/deploy/
ssh nas "cd /home/nasuser/deploy && tar xzf fn-linux.tgz"
```

在 NAS 上准备配置并启动（请先确保宿主机 `18081` 与准备选用的对外端口均空闲）：

```bash
cd /home/nasuser/deploy/linux
cp config/config.example.json config/config.json
docker compose up -d --build
```

`compose.yaml` 的关键点：

- `network_mode: host`：管理口需要绑定宿主机 `127.0.0.1:18081`；对外网关端口由用户在首次设置页选择，必须直接绑定宿主机。固定 `ports` 无法发布运行时选择的端口，也无法让 Docker 发布端口直达容器回环监听；host 模式不创建 Compose 专属 bridge/子网、不发布固定端口。
- `container_name: fn-tunnel-gateway`；挂载宿主机 `./config:/app/config:rw`（首次设置需写回密钥、对外端口与策略）；`read_only: true`、`tmpfs: /tmp`、`cap_drop: ALL`、`no-new-privileges:true`，容器镜像使用非 root `node` 用户（UID 1000）。
- 镜像只包含 `config.example.json`，不会打包真实密钥或私有配置。宿主机 `./config` 目录需对容器内 `node` 用户（UID 1000）可写（如 `sudo chown -R 1000:1000 config` 或按你的部署 UID 调整）。

也可以使用 `docker run`，但 `--name` 必须是 `fn-tunnel-gateway`，并使用 host 网络：

```bash
docker build -t fn-tunnel-gateway:0.1.0 .
docker run -d --name fn-tunnel-gateway --restart unless-stopped \
  --network host \
  -v /home/nasuser/deploy/linux/config:/app/config:rw \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  fn-tunnel-gateway:0.1.0
```

## 3. 首次设置与验证

在配置对外映射之前，先在本机/SSH 隧道完成网关首次设置：

1. 在 NAS 本机确认 `curl http://127.0.0.1:18081/healthz` 返回 `{"status":"ok"}`，`readyz` 返回 `503 {"status":"setup_required"}`；
2. 通过本机或 SSH 隧道打开 `http://127.0.0.1:18081/`，按第 1 节填写独立密钥、对外网关端口与允许访问的目标范围并提交；若 `ssh -L` 被拒绝，使用 `node tools/ssh-management-tunnel.mjs --ssh nas --local-port 18081`（详见根 README 与 `linux/README.md`）；
3. 记录页面只显示一次的访问密钥；确认 `readyz` 变为 `{"status":"ready"}`，`ss -ltn` 显示 `127.0.0.1:18081` 与 `0.0.0.0:<对外端口>`；刷新页面应显示已锁定状态页，无密钥/端口/策略设置入口。

> 400/409 等失败场景：非法密钥/目标/端口、占用端口会在写入前拒绝且不改变配置；再次提交返回 `409 already_setup`。管理端口上的 WebSocket 升级始终返回 404。

## 4. 对外网关端口、FN Connect 与客户端入口

1.0.10 的对外端口是运行时选择的，应用无法自动在 FN Connect 或路由器上创建映射；请手动为它配置入口：

- 局域网直接访问：`ws://<NAS 局域网 IP>:<对外端口>`（路径 `/wisp/`），仅适合受信任网络调试；客户端有内网保护，检测到与网关同一局域网会拒绝启动隧道；
- 公网/外网访问：在 FN Connect、反向代理或防火墙上把某个 **HTTPS/WSS 入口**映射到 NAS 的 `0.0.0.0:<对外端口>`，由入口终止 TLS，客户端填写 `wss://<你的入口域名>`（端口按实际映射）。不要把明文 `ws://` 外部端口直接暴露到公网；
- 网关在外部端口只提供 `/wisp/` WebSocket，`GET /`、`/healthz`、`/api/setup` 等均返回 404；`/healthz`、`/readyz` 和管理页只在回环 `18081` 提供。

**Windows / Android 客户端**：在「网关连接」→「隧道入口」手工填入上述 `ws://` 或 `wss://` 入口（`http://`/`https://` 会被转换为 `ws://`/`wss://`），路径保持 `/wisp/`；在「设备令牌」填入首次设置页生成的密钥。飞牛应用不提供 Docker 快捷访问或固定隧道端口（manifest `service_port=0` 仅用于飞牛统一网关的应用「打开」管理页入口），旧的自动发现流程可能失败，以手工填写为准。若客户端收到 401/403，检查令牌与入口是否正确；客户端不会回退到任何内置/公开令牌。

客户端通过外网入口连接后，状态应显示 `READY` /「已连接」。注意：客户端有内网保护，检测到网关入口与当前设备处于同一局域网，或分流路由与本机网段重叠时，会拒绝启动隧道并提示「已经在内网，不能启动隧道服务」；这是设计行为，外网验证请使用真实的公网/反代入口或不同网段环境。

## 5. 日常运维与重置

```bash
ssh nas "docker logs --tail 50 fn-tunnel-gateway"
ssh nas "docker restart fn-tunnel-gateway"
```

设置完成后网关只在启动时读取配置；网页已锁定。独立 `linux/` 部署要重置密钥/对外端口/目标范围：先 `docker compose down`（或停止/删除容器），备份并删除 `linux/config/config.json`，再 `docker compose up -d` 重新首次设置。飞牛应用则卸载后重新安装（卸载钩子会清除 `config.json`）。如果更换密钥，需同步更新 Windows / Android 客户端。若客户端收到 401 或 403，优先检查：

1. 客户端令牌是否与首次设置页设置的密钥完全一致；是否误用了已停用的公开示例令牌或过短/带空白的值；
2. 客户端「隧道入口」是否指向正确的对外网关端口/`wss://` 入口，路径是否为 `/wisp/`；
3. 客户端登录会话或 Cookie 是否过期，必要时重新登录；
4. 对外端口是否在宿主机 `0.0.0.0` 监听，防火墙/FN Connect/反向代理映射是否指向该端口；管理端口 `127.0.0.1:18081` 不应被外部访问。

## 6. 公开部署检查清单

- [ ] 已从 `config.example.json` 创建 `config.json`，且没有把真实令牌提交到 Git。
- [ ] 已通过本机/SSH 隧道访问 `127.0.0.1:18081` 完成首次设置：独立随机访问密钥（≥16 位）、对外网关端口（1024–65535，非 18081）、按需明确允许的目标/端口；未使用公开示例/默认令牌，客户端已填写该密钥。
- [ ] 未填写 `0.0.0.0/0`、`::/0` 或过宽网段/端口；`allow_unsafe_targets=false`。
- [ ] 首次设置后 `readyz` 返回 `ready`、`/` 显示已锁定状态页、`POST /api/setup` 返回 409；首次设置完成前未开放对外端口。
- [ ] `ss -ltn` 确认 `18081` 仅绑定 `127.0.0.1`，对外端口绑定 `0.0.0.0` 且仅提供 `/wisp/` 隧道；从其他主机无法访问 18081。
- [ ] 对外入口使用 TLS（`wss://`）；`18081` 未暴露，明文 `ws://` 外部端口未直接暴露到公网。
- [ ] 已按需通过防火墙/FN Connect/反代限制可访问对外端口的来源；知道遗忘密钥/端口时只能卸载重装飞牛应用（或删除独立部署的 `config.json` 后重启）。
- [ ] 首次设置完成后 `config.json` 权限为 600，且已备份到安全位置。
- [ ] 容器名保持 `fn-tunnel-gateway`；Windows / Android 客户端手工填写的是自己网关的对外端口入口和令牌，而不是他人的 FN ID、容器 ID 或 NAS IP。
