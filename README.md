# FN Connect Tunnel

通过飞牛 FN Connect 的 HTTPS/WSS 入口，把外网客户端接入家中局域网的三端隧道方案：

- `linux/`：Linux 网关（Node.js），部署在飞牛 NAS 的 Docker 中，负责鉴权、ACL 校验和流复用。
- `fnos/`：飞牛 fnOS 应用（`fnpack` 打包为 `.fpk`，可在应用中心一键安装），把 `linux/` 网关封装为原生应用入口；`linux/` 网关完整保留，两种部署方式二选一。详见「[飞牛应用（.fpk）安装](#二飞牛应用fpk安装新增可选)」与 [`docs/FNOS_APP_INSTALL.md`](docs/FNOS_APP_INSTALL.md)。
- `windows/`：Windows 客户端（Node.js 核心 + 本地控制页 + WebView2 登录窗口 + Wintun 虚拟网卡）。
- `android/`：Android 客户端（Flutter + VpnService 虚拟网卡）。
- `tools/`：管理端口 SSH 隧道小工具（`ssh-management-tunnel.mjs`）。飞牛默认禁用 `ssh -L` 端口转发，该工具通过 SSH 执行通道把本机回环端口转发到 NAS 的 `127.0.0.1:18081`。

> **1.0.10 / v1.2.10 架构：** 网关改为双监听。`18081` 只绑定 NAS 本机 `127.0.0.1`，仅用于首次设置/管理（本机或 SSH 隧道；不对外提供隧道）；首次设置页中新增「对外网关端口」（1024–65535，不能为 18081），设置成功后该端口在 `0.0.0.0` 上对外提供 `/wisp/` 隧道连接。设置完成后锁定；忘记密钥/端口或需要修改，飞牛应用只能卸载并重新安装（卸载会删除 `config.json`）。飞牛应用采用 host 网络；**1.0.5 通过飞牛统一网关 `/app/fn-tunnel-gateway` 恢复应用中心/桌面的「打开」入口**（请求由 fnOS 登录校验后经 Unix Socket `target/app.sock` 转发，仅管理员可见），点击「打开」即可看到首次设置/锁定页，同时 18081 仍仅 NAS 本机。1.0.10 修复经统一网关提交首次设置时因 `Origin`/`Host` 端口差异被误拒的问题（按主机名忽略端口比较，兼容 `X-Forwarded-Host` 与 fnOS 网关身份头；直连回环仍严格同源校验）。标准 `ssh -L` 如被 NAS 的 `AllowTcpForwarding no` 拒绝，请使用下方 SSH 隧道工具。

三端共用 [`docs/PROTOCOL.md`](docs/PROTOCOL.md) 的二进制 WebSocket 隧道协议。

---

## 新手教程

按下面四步完成配置。Windows 与 Android 的操作入口名称略有差异，均已分别标注。

Android 与 Windows 客户端都提供左侧菜单，顶部有菜单展开/收起按钮，菜单顺序依次为「状态」「FN Connect 登录」「网关连接」「代理与转发」「新手教程」。Android 端默认完全收起隐藏左侧菜单，点击菜单按钮后以抽屉浮层展开，选择页面后自动收起；Windows 端左侧为可折叠/展开的侧栏。修改后的配置会自动保存并生效，没有逐页保存按钮。

> **重要：网关容器名保持 `fn-tunnel-gateway`。**
> 飞牛应用的「打开」入口只用于显示首次设置/锁定状态页（经飞牛统一网关与 NAS 登录，仅管理员）；它不再提供 Docker「快捷访问」18081 或固定 `service_port`/FN Connect 隧道入口。Windows / Android 客户端原先通过 Docker 快捷访问自动发现 18081 的流程在 1.0.10 上不适用，需要在「网关连接」→「隧道入口」手工填写对外网关入口（例如 `ws://<NAS 地址>:<对外端口>`；公网/外网请通过 FN Connect/反向代理/防火墙映射为 `wss://` 入口）。

### 第一步：部署网关并设置对外网关入口

先按下文「部署教程」部署网关：可选择原有 `linux/` Docker Compose 方式，或飞牛应用 `.fpk` 方式（二选一；两者都使用 host 网络并保持容器名 `fn-tunnel-gateway`）。

1. **打开管理页**：最简单的是在飞牛应用中心/桌面点击「FN Tunnel 网关」的**打开**（经飞牛统一网关 `/app/fn-tunnel-gateway`，需 NAS 登录、仅管理员可见），安装后应直接显示首次设置页。也可以从 NAS 本机或 SSH 隧道访问仅监听 `127.0.0.1` 的管理端口 `18081`：在 NAS 本机上直接打开 `http://127.0.0.1:18081/`；从电脑访问时建立 SSH 隧道（`ssh -L` 被 NAS 禁用时使用仓库自带工具）：

   ```powershell
   node tools/ssh-management-tunnel.mjs --ssh fn --local-port 18081
   # 保持该窗口运行，然后在浏览器打开 http://127.0.0.1:18081/
   ```

2. **完成首次设置并锁定**：填写独立设备密钥（≥16 位，留空自动生成，拒绝公开示例令牌）、**对外网关端口**（1024–65535、空闲、不能为 18081）、以及明确允许访问的目标网段与 TCP/UDP 端口（目标留空 = 不允许任何内网目标；TCP/UDP 端口各提供「全部端口（all，默认）」或「自定义端口」，仅自定义时显示输入框）。提交后密钥只显示一次、`readyz` 变为 `ready`、页面永久锁定。密钥和对外端口之后只能通过卸载并重新安装飞牛应用重置；独立 `linux/` 部署删除 `config.json` 后重启以重新设置。**设置完成前不要开放对外端口。**
3. **开放/映射对外网关端口**：该端口在 NAS 的 `0.0.0.0:<对外端口>` 监听，仅提供 `/wisp/` 隧道；请按需在防火墙/FN Connect/路由器/反向代理中把它开放或映射给客户端。应用不提供固定隧道 `service_port`/Docker 快捷访问，需要你自行为所选对外端口配置映射；公网访问请用 TLS 终止后的 `wss://` 入口，不要把明文外部端口直接暴露到公网。

**客户端隧道入口**（替代旧的 Docker 快捷访问 18081 自动发现）：

- 局域网内调试：`ws://<NAS 局域网地址>:<对外端口>`，路径保持默认 `/wisp/`；
- 跨网络/公网：把你配置的 FN Connect/反向代理域名入口指向 NAS 的对外网关端口，客户端填写 `wss://<入口域名>`（端口按你的映射，例如 `wss://<域名>:<端口>`）；
- **Windows**：打开「网关连接」→「隧道入口」手工填入上述入口地址并确认；输入 `http://`/`https://` 会自动转换为 `ws://`/`wss://`，修改自动保存生效。
- **Android**：在「网关连接」页手工填写入口地址；`http://`/`https://` 同样会自动转换。修改自动保存。
- 路径保持默认的 `/wisp/` 即可。客户端仍保留旧的自动发现逻辑以兼容旧网关；在 1.0.10 上可能无法发现，请以手工填写为准。

### 第二步：填写登录页地址与设备令牌

登录页地址是飞牛的默认登录地址，也就是 FN 设置的地址：

```text
https://5ddd.com/<FN ID>
```

示例：

```text
https://5ddd.com/example-fn-id
```

设备令牌**没有默认值**，也不再提供公开示例令牌（旧的公开示例令牌已被网关拒绝）。请把首次设置页显示/设置的独立访问密钥填入 Windows / Android 客户端的「设备令牌」；该密钥仅在首次设置成功时显示一次，请立即保存。忘记密钥或修改密钥只能卸载重装飞牛应用（独立 Linux 部署则删除配置后重新首次设置）。

登录页地址在使用过程中保持不变；如使用旧版自动发现流程，它只会更新 `entryUrl`（Windows `loginBridge.url` / `approvedOrigin` 不会被改写）。

- **Windows**：打开左侧「FN Connect 登录」，在「飞牛登录页地址」与「设备令牌」中完成配置；修改后会自动保存，没有逐页保存按钮。
- **Android**：打开左侧「FN Connect 登录」→「登录设置」填写「登录页地址」，并在「FN Connect 登录」→「设备令牌」核对设备令牌；修改后会自动保存，没有逐页保存按钮。

### 第三步：确认隧道入口与连接

1.0.10 上原来的 Docker「快捷访问」18081 自动发现不再可用（18081 仅 NAS 本机管理），请先按第一步在「网关连接」→「隧道入口」手工填写对外端口入口。若仍使用旧版/已配置的飞牛登录流程：

- **Windows**：打开「FN Connect 登录」→「打开飞牛登录页」完成飞牛账号登录；若自动发现失败，直接在「网关连接」→「隧道入口」手工填写入口并保存。隧道显示「已连接」即正常；若设备令牌被网关以 403 拒绝，客户端不会使用任何内置或公共令牌回退，请核对「设备令牌」是否为首次设置页设置的密钥。
- **Android**：打开「FN Connect 登录」→「打开飞牛登录页」完成登录（如自动发现不可用，跳过并手工填写「网关连接」页的入口）；随后在「网关连接」确认入口、在「FN Connect 登录」→「设备令牌」核对密钥。隧道状态显示 `READY` 即连接正常。若提示 403，请核对登录状态与设备令牌。

> 登录完成后的自动连接同样受内网检测约束：若检测到设备与网关处于同一内网（或分流路由与本机网段重叠），自动连接会被拦截并提示「已经在内网，不能启动隧道服务」。

### 第四步：启动虚拟网卡并设置路由网段

只把你需要走隧道的内网网段写进路由列表，其余流量不受影响。客户端的「虚拟网卡开关」同时控制隧道网关与虚拟网卡：开启时自动连接隧道网关并启动虚拟网卡，关闭时自动停止虚拟网卡并断开隧道网关，没有单独的「连接/断开」隧道网关按钮。两个客户端启动时默认不自动连接、也不自动启动隧道或虚拟网卡，由该主开关触发。

- **Windows**：Windows 客户端的虚拟网卡功能受 `config.json` 的 `tun.enabled` 控制，默认 `false`（此时控制页隐藏 TUN 开关并显示已禁用）；需要 TUN 时请在 `config.json` 设 `tun.enabled: true` 后重启客户端。启用后打开「状态」→「虚拟网卡服务」，在「路由网段」中填写需要的网段（例如 `192.168.1.0/24`），修改后会自动保存；然后点击大号「虚拟网卡开关」开启。首次启动 TUN 会弹出一次管理员权限确认（UAC），用于安装常驻服务（服务绑定 `%LOCALAPPDATA%\FNTunnel` 下的安装文件，不再绑定源码目录）；之后开启/关闭不再提权。`tun.autoStart` 默认 `false`；仅当显式设为 `true`、TUN 已启用且已安装服务并通过内网检测时，客户端启动会自动启动虚拟网卡（仍不会自动连接网关，也不会弹 UAC；旧服务路径不符时会提示，点击开关后再经 UAC 重建服务）。
- **Android**：在「状态」页的「虚拟网卡（TUN）」中填写分流路由（CIDR，逗号分隔，例如 `192.168.1.0/24`），然后点击「虚拟网卡开关」并授予系统 VPN 权限。路由修改会自动保存，重启应用后仍保留；当前 Android 端仅转发 TCP。

> **内网检测**：客户端检测到网关入口位于当前局域网同一网段，或分流路由与本机局域网网段重叠时，会拒绝启动隧道并提示固定文案「已经在内网，不能启动隧道服务」（可带括号详情）；登录完成后的自动连接同样会被拦截，不能绕过。

---

## 部署教程

### 一、部署 Linux 网关（Compose，主机网络）

1. 准备配置：公开克隆不包含可直接启动的 `linux/config/config.json`（该文件含私有密钥并被 `.gitignore` 忽略）。请从模板创建配置：

```bash
cd linux
cp config/config.example.json config/config.json
```

配置模板默认值：

- `listen`：`127.0.0.1:18081`（仅 NAS 本机管理/首次设置，不对外提供隧道）
- `gateway.port`：`0`（未设置；首次设置时在页面填写对外网关端口，1024–65535，不能是 18081）
- `path`：`/wisp/`
- `authorization.required`：`true`
- `authorization.devices[]`：空数组（待首次设置）；**旧的公开示例令牌会被网关拒绝，设备密钥至少 16 位且不得使用公开示例值**。首次设置页会创建独立随机密钥（留空自动生成，或手动设置）
- `policy.allowed_targets[]`：空数组（**默认拒绝全部内网目标**）；只允许首次设置页中明确填写的目标网段与端口
- `policy.allow_unsafe_targets`：`false`（除非明确需要访问回环/链路本地地址）

2. 构建并启动容器（在 NAS 上执行）：

```bash
docker compose up -d --build
```

`compose.yaml` 必须使用 **`network_mode: host`**：管理监听要绑定到宿主机 `127.0.0.1:18081`，而对外端口是运行时才在页面选择的，Docker 创建容器时固定发布的端口无法支持这种双监听架构；host 模式不创建 Compose 专属 bridge/子网，也不发布固定端口。容器仍是只读根目录、`cap_drop: ALL`、`no-new-privileges`、非 root 用户，挂载宿主机 `./config:/app/config:rw`（首次设置需写回密钥、对外端口与允许策略）。建立容器前请确认宿主机 `18081` 与准备选用的对外端口均空闲。宿主机 `./config` 目录需对容器内 `node` 用户（UID 1000）可写；镜像只包含 `config.example.json`，不会打包真实密钥或私有配置。

> **容器名保持 `fn-tunnel-gateway`。** 不要修改 `compose.yaml` 的 `container_name`。1.0.10 起不再提供 Docker「快捷访问」18081 入口，客户端自动发现不再适用，需手工填写对外网关入口。

3. **通过 SSH 隧道完成首次设置（必须）**：在 NAS 本机或通过 SSH 隧道访问 `127.0.0.1:18081`。`ssh -L` 可用时执行 `ssh -L 18081:127.0.0.1:18081 <用户>@<NAS>`；fnOS 默认 `AllowTcpForwarding no` 拒绝时使用仓库工具：

   ```powershell
   node tools/ssh-management-tunnel.mjs --ssh fn --local-port 18081
   # 浏览器打开 http://127.0.0.1:18081/
   ```

   在「首次安全设置」页设置独立访问密钥（≥16 位）、**对外网关端口**、以及允许访问的目标网段与 TCP/UDP 端口（留空 = 不允许任何内网目标；不要填 `0.0.0.0/0` 或 `::/0`）。设置成功后密钥只显示一次、页面锁定、外部端口立即监听，再次 `POST /api/setup` 返回 409。设置完成前不要开放对外端口。之后若要重置/忘记密钥或端口：飞牛应用只能卸载重装；独立 `compose` 部署执行 `docker compose down`，备份并删除 `linux/config/config.json` 后再 `docker compose up -d` 重新首次设置。

4. **开放/映射对外网关端口**：设置完成后网关在宿主机 `0.0.0.0:<对外端口>` 提供 `/wisp/` 隧道，其他 HTTP 路径返回 404。请按需在防火墙/FN Connect/路由器/反向代理中开放或映射该端口，并只允许可信网络访问；公网暴露时使用 TLS 终止后的 `wss://` 入口，不要把明文 `ws://` 直接暴露到公网。1.0.10 不再向 FN Connect 自动注册 `service_port`/Docker 快捷访问，所选端口需要你自行配置映射。客户端「网关连接」→「隧道入口」填写 `ws://<NAS 地址>:<对外端口>`（局域网）或你的 `wss://` 入口。

5. 验证网关状态（在 NAS 本机执行）：

```bash
curl http://127.0.0.1:18081/healthz   # 期望 {"status":"ok"}
curl http://127.0.0.1:18081/readyz    # 首次设置前 503 setup_required；设置并监听后 {"status":"ready"}
ss -ltn | grep -E ':(18081|<对外端口>)\b'   # 期望 127.0.0.1:18081 与 0.0.0.0:<对外端口>
```

从另一台电脑验证：`http://<NAS LAN IP>:18081/` 应无法连接；`http://<NAS LAN IP>:<对外端口>/` 应返回 404（说明端口可达，且只提供隧道 WebSocket）；客户端使用设备密钥连接 `/wisp/` 收到 `STATE READY` 即正常。

查看日志：

```bash
docker logs --tail 50 fn-tunnel-gateway
```

更详细的字段说明与联调记录见 [`linux/README.md`](linux/README.md) 和 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

### 二、飞牛应用（.fpk）安装

`fnos/` 是符合[飞牛应用开放平台](https://developer.fnnas.com/docs/guide/)规范的飞牛应用 **FN Tunnel 网关**：用官方 `fnpack` 打包成 `.fpk`，在飞牛「应用中心 → 手动安装」或 `appcenter-cli install-fpk` 安装，由 fnOS 托管网关容器的启停。`linux/` 网关与飞牛应用两种方式二选一，不要同时运行（都需要宿主机 `18081` 和容器名 `fn-tunnel-gateway`）。

**当前应用版本 1.0.10（双监听 + host 网络 + 飞牛统一网关「打开」入口）要点**：

- 应用名与容器名仍为 `fn-tunnel-gateway`；镜像使用官方多架构 `node:20-alpine`；网关源码在打包时从 `linux/` 同步进包。**`desktop_uidir=ui`、`desktop_applaunchname=fn-tunnel-gateway.main`、`service_port=0`、`checkport=false`**：`app/ui/config` 声明飞牛统一网关入口（`gatewayPrefix=/app/fn-tunnel-gateway`、`gatewaySocket=app.sock`、`type=iframe`、`allUsers=false`）。点击「打开」由 fnOS 登录校验后转发到 `/var/apps/fn-tunnel-gateway/target/app.sock`，显示首次设置/锁定页；**没有 Docker 快捷访问 18081**，客户端仍需手工填写对外网关端口入口。
- 管理端口 **`18081` 只绑定 NAS 本机 `127.0.0.1`**，仅用于首次设置/管理（本机或 SSH 隧道访问），不对外提供隧道，也不接受 WebSocket（升级请求返回 404）。
- Compose 使用 **`network_mode: host`**（不创建 bridge/子网、无 `ports`）：管理口必须绑定宿主机回环，而首次设置页选择的**对外网关端口**（1024–65535，不能是 18081）需要直接绑定宿主机 `0.0.0.0:<端口>` 对外提供隧道；Docker 固定发布端口无法满足该双监听设计。容器仍只读根目录、`cap_drop: ALL`、`no-new-privileges`、非 root 用户（`TRIM_UID:TRIM_GID`）并带健康检查。
- Compose 将 `${TRIM_APPDEST}` 挂到 `/target:rw`（仅用于容器创建统一网关 Socket `app.sock`），并把 `gateway`/`docker`/`ui`/`config` 子目录再次只读挂载，保持打包代码不可被容器改写；环境变量 `FN_GATEWAY_SOCKET=/target/app.sock`、`FN_GATEWAY_PREFIX=/app/fn-tunnel-gateway`。
- 模板仍为 `authorization.devices=[]`、`policy.allowed_targets=[]`、`policy.allow_unsafe_targets=false`、`gateway.port=0`；首次启动 `readyz=503 setup_required`，无设备密钥、无对外监听。公开示例令牌被拒绝，设置后页面永久锁定，`config.json` 权限 600。应用 Socket 权限 660、属主为应用包用户。
- **忘记/修改密钥或对外端口只能卸载重装应用**：1.0.10 的卸载钩子会删除 `config.json`，重装后回到首次设置页（已真机验证）；卸载还会移除容器、应用目录与共享目录内的配置，不会保留旧端口/密钥。
- 从 1.0.3 升级/覆盖时旧 `config.json` 可能保留：因旧配置没有 `gateway.port`，新版本仍会进入首次设置页（旧的 `listen: 0.0.0.0:18081` 自动迁移为 `127.0.0.1:18081`）；请重新填写对外端口并提交密钥与允许目标（可沿用旧密钥/目标）。直接卸载 1.0.10 再安装则从头开始。
- 应用说明保留「免费隧道/速率取决于 FN Connect/Windows 与 Android Release 下载页」，并写明 18081 仅本机管理与卸载重装重置；**不包含任何公开示例令牌字面量**。

1. 构建 `.fpk`（需要 Node.js ≥ 20 与官方 [`fnpack`](https://developer.fnnas.com/docs/cli/fnpack/) 1.3.4+）：

   ```powershell
   cd fnos
   $env:FNPACK_BIN = 'C:\tools\fnpack.exe'   # fnpack 可执行文件路径，或加入 PATH
   node scripts/build-fpk.mjs              # 产出 fnos/dist/fn-tunnel-gateway-1.0.10.fpk（默认未签名调试包）
   ```

   bash 下为 `FNPACK_BIN=/path/to/fnpack node scripts/build-fpk.mjs`。需要签名包时，按[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)配置证书并 `fnpack cert import` 后运行 `node scripts/build-fpk.mjs --sign`。也可直接从 [GitHub Releases v1.2.10](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.10) 下载已签名成品 `FNConnectTunnel-fnOS-1.0.10.fpk`（**120,616 字节**，SHA-256 `c056e2235bf01ba22d56b8cab36a554b17ca64f019fcc500330b065cf07cf77c`，`META-INF/signature.json` 为 RSA-SHA256），跳过构建。
2. 安装到飞牛（两种方式任选）：
   - **应用中心**：应用中心 → 手动安装 → 选择 `FNConnectTunnel-fnOS-1.0.10.fpk`（Release 资产已签名；自行构建的未签名调试包会出现「未经验证应用安全提示」，确认来源可信后继续）。
   - **SSH + appcenter-cli**：`appcenter-cli install-fpk /tmp/FNConnectTunnel-fnOS-1.0.10.fpk`（需要 root 或具备应用中心 RPC 权限的账号，必要时加 `sudo`）。`install-fpk` 不会升级已安装应用，换版本请先 `uninstall fn-tunnel-gateway` 再安装；CLI 可能输出 `Accepting package signature risk for local application` 提示后继续，确认来源可信即可。
3. **打开首次设置页（必须）**：安装后应用自动启动，此时 `readyz=503 setup_required`，`18081` 只监听 `127.0.0.1`。**首选：在飞牛应用中心/桌面点击本应用「打开」**（经飞牛统一网关，需 NAS 登录、仅管理员可见），应显示首次设置页；也可用 NAS 本机/SSH 隧道访问 `127.0.0.1:18081`：
   - 在 NAS 本机或电脑上建立到 `127.0.0.1:18081` 的隧道。fnOS 默认 `/etc/ssh/sshd_config.d/trim_sshd.conf` 设置 `AllowTcpForwarding no`，普通 `ssh -L` 会被拒绝（`administratively prohibited`）；请使用本仓库工具（保持窗口运行，使用你自己的 SSH 别名或 `user@host`）：

     ```powershell
     node tools/ssh-management-tunnel.mjs --ssh fn --local-port 18081
     # 浏览器打开 http://127.0.0.1:18081/
     ```

     也可在 NAS 上执行 SSH 命令后用 `curl`，或使用允许转发的 `ssh -L 18081:127.0.0.1:18081 <用户>@<NAS>`。工具只在电脑 `127.0.0.1` 监听，不修改 NAS 的 sshd 配置。
- 在「FN Tunnel 网关 · 首次安全设置」页设置：独立访问密钥（≥16 位，留空自动生成，拒绝公开示例令牌）、**对外网关端口**（1024–65535、空闲、不能为 18081）、允许访问的目标网段与 TCP/UDP 端口（目标留空 = 不允许任何内网目标；TCP/UDP 端口默认都是「全部端口（all）」，选择「自定义端口」才显示逗号分隔端口输入框；拒绝 `0.0.0.0/0`、`::/0`）。提交成功后密钥只显示一次、页面锁定、外部端口立即监听；再次 `POST /api/setup` 返回 409。
   - 忘记密钥/对外端口或要修改：仅支持卸载并重新安装应用；1.0.10 卸载会删除配置，重装回到首次设置页。
   - 配置位于应用数据共享目录 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`（也可经 `/var/apps/fn-tunnel-gateway/shares/config/config.json`），首次设置后权限为 600；`config.json` 含设备密钥，请勿公开。
4. 验证（NAS 本机执行）：

   ```bash
   curl http://127.0.0.1:18081/healthz   # {"status":"ok"}
   curl http://127.0.0.1:18081/readyz    # 设置前 503 {"status":"setup_required"}；设置并监听后 {"status":"ready"}
   ss -ltn | grep -E ':(18081|18082)\b'   # 期望 127.0.0.1:18081 与 0.0.0.0:<对外端口>
   docker ps --filter name=fn-tunnel-gateway       # Up (healthy)
   ```

   从另一台电脑：`http://<NAS IP>:18081/` 应无法连接；`http://<NAS IP>:<对外端口>/` 应能连通但返回 404（只提供 `/wisp/` 隧道）。完成设置后 `POST /api/setup` 返回 409，`/` 为锁定状态页。
5. **对外网关端口与客户端接入**：所选对外端口在 NAS 上 `0.0.0.0` 监听；请通过 FN Connect/防火墙/路由器/反向代理把它开放或映射给客户端。**应用不提供固定隧道 `service_port`（manifest 的 `service_port=0` 仅用于统一网关应用入口，不是隧道端口）或 Docker 快捷访问，原来的 18081 自动发现不再可用**；请手动在客户端「网关连接」→「隧道入口」填写 `ws://<NAS 地址>:<对外端口>`（局域网）或你配置的 TLS `wss://` 入口，并在「设备令牌」填写首次设置页的密钥。公网访问请经 TLS 终止，勿把明文外部端口直接暴露到公网。

> **安装前注意**：若此前已部署过 `linux/` 网关，请先停止/删除旧的 `fn-tunnel-gateway` 容器以释放 `18081` 与容器名；飞牛应用 1.0.10 升级前也建议备份 `config.json`。完整的安装、首次设置、升级/卸载与排障步骤见 **[`docs/FNOS_APP_INSTALL.md`](docs/FNOS_APP_INSTALL.md)**；构建与实测范围见 [`fnos/README.md`](fnos/README.md)。

> **真机实测结果（1.0.10 / v1.2.10）**：在真实飞牛 fnOS 1.2.1202（x86_64）上对签名包 **1.0.10**（120,616 字节，SHA-256 `c056e2235bf01ba22d56b8cab36a554b17ca64f019fcc500330b065cf07cf77c`）执行：全新安装后应用 `1.0.10 / running`、容器 `Up (healthy)`、`network_mode=host`、非 root/只读/`cap_drop=ALL`；`ss -ltn` 仅 `127.0.0.1:18081`，`readyz=503 setup_required`，模板 `listen=127.0.0.1:18081`、`gateway.port=0`、`devices=[]`、`allowed_targets=[]`。容器在 `/vol1/@appcenter/fn-tunnel-gateway/app.sock` 创建统一网关 Socket（应用包用户、660），日志 `ui_socket.listen path=/target/app.sock prefix=/app/fn-tunnel-gateway`；经该 Socket 实测：`/app/fn-tunnel-gateway` → 308 `/app/fn-tunnel-gateway/`，首次设置页含 `id="gateway-port"` 与相对 `setup.js` 引用，错误 Origin 的 POST 返回 403，合法 POST `/app/fn-tunnel-gateway/api/setup`（旧 23 位密钥 + 旧三条目标 + 对外端口 18082）成功并写入权限 600 的 `config.json`，锁定页与再次提交 409；`readyz` 随即 `ready`，监听 `127.0.0.1:18081` + `0.0.0.0:18082`，重启容器后 Socket 与两个监听恢复；Windows 访问 NAS 18081 不可达、18082 可达（HTTP 404），`ws://<NAS>:18082/wisp/` 旧密钥收到 `STATE READY`，错误令牌/公开示例令牌 403，管理口 WS 404。应用中心/桌面「打开」由飞牛统一网关 `/app/fn-tunnel-gateway` 提供（需 NAS 登录、仅管理员入口）；本轮通过本机 Socket 直连验证了该入口的页面/资源/POST/锁定全流程，真实管理员登录后的浏览器点击需在飞牛界面确认。`linux` 54/54、`fnos` 17/17（含统一网关 Socket 路由端到端）、helper 3/3、Windows 194/194、Android 94/94 通过；本轮未重新打包客户端二进制。

### 三、Windows 客户端

**直接使用安装包**：

- 产物位于 `windows/dist/FNConnectTunnel-Setup-<版本>.exe`，按当前用户安装到 `%LOCALAPPDATA%\FNTunnel`，无需管理员权限；首次开启虚拟网卡（TUN）时再弹出一次 UAC 安装常驻服务，之后不再提权。Release 中可直接下载 [`windows/dist/FNConnectTunnel-Setup-1.1.0.exe`](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.1.0)。
- 安装包自带 `node.exe`、`ws`、`hev-socks5-tunnel`、`wintun.dll`、`FNTunnel.exe` 托盘启动器、`TunHost.exe` 与登录助手，目标机器不需要另装 Node.js。
- 安装后从开始菜单或桌面快捷方式启动的是 `FNTunnel.exe` 托盘程序：不弹黑色控制台窗口，客户端在后台运行，任务栏通知区域显示图标。**双击托盘图标**或右键选择「打开管理页面」，会用默认浏览器打开本地控制页 `http://127.0.0.1:18090/`，所有配置与管理都在网页里完成；右键菜单还可以切换「开机自动启动」和「退出」。关闭浏览器页面不会停止客户端，只有在托盘菜单选择「退出」才会结束隧道与后台进程。开机自启写入当前用户的 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`，不需要管理员权限；安装向导的「Start with Windows」任务首次安装默认勾选，之后可随时在托盘菜单切换，升级安装也不会强行覆盖你的选择。

**从源码构建安装包**（需要 Node.js >= 20）：

```powershell
cd windows
npm install
powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1 -Version 1.1.0
```

**从源码直接运行**（带控制台窗口，便于开发调试；关闭窗口即停止客户端）：

```powershell
cd windows
npm install
copy config.example.json config.json
# 编辑 config.json，填写网关为该 Windows 设备登记的 token；也可用环境变量覆盖：
# $env:FN_TUNNEL_TOKEN = "<设备令牌>"
node src/main.js --config config.json
```

普通用户建议使用安装包与托盘启动器；`node src/main.js` 或双击 `windows/start.bat` 是带终端窗口的源码运行方式。本地控制页地址为 `http://127.0.0.1:18090/`。配置字段与登录桥说明见 [`windows/README.md`](windows/README.md)。

### 四、Android 客户端

普通用户可直接在 GitHub Releases 的 `v1.1.0` 资产中下载已签名 APK 安装；首次启动按提示授予 VPN 权限，并填写自己网关的登录页、入口和设备令牌。`v1.1.0` 的 Windows/Android 二进制是 1.0.10 架构变更前的旧构建（仍内置旧默认令牌、自动发现目标为 18081），连接 1.0.10 网关时请务必手动填写新的设备密钥，并在「网关连接」→「隧道入口」填入对外网关端口入口；本轮未重新打包客户端发行版。

从源码构建需要 Flutter SDK 与 Android SDK：

```powershell
cd android
flutter pub get
flutter run          # 调试运行
flutter build apk --debug
```

Debug APK 输出位置：`android/build/app/outputs/flutter-apk/app-debug.apk`。Release 签名构建需要本机 `android/android/key.properties` 与 keystore，这些文件不随仓库提供；公开仓库不包含签名密钥。安装后按前文「新手教程」配置。详细说明见 [`android/README.md`](android/README.md)。

### 五、测试与验证

```powershell
# Linux 网关（54 项）
cd linux; npm install; npm test

# 管理端口 SSH 隧道工具（3 项，仓库根目录）
node --test tests/ssh-management-tunnel.test.mjs

# Windows 客户端（194 项，含针对真实 Linux 网关的端到端测试）
cd windows; npm install; npm test

# Android 客户端（94 项；e2e 需要 PATH 中有 node 且 linux/node_modules/ws 存在）
cd android; flutter analyze; flutter test -j 1 -r expanded

# 飞牛应用（.fpk，17 项）：打包规范、脚本、网关运行、卸载重置与产物解包验证
cd fnos; $env:FNPACK_BIN = 'C:\tools\fnpack.exe'; npm test
```

---

## 文档索引

- [`docs/PROTOCOL.md`](docs/PROTOCOL.md)：三端共用的二进制隧道协议与流控模型
- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)：整体架构与安全边界
- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)：NAS 网关部署与联调实测记录
- [`docs/FNOS_APP_INSTALL.md`](docs/FNOS_APP_INSTALL.md)：飞牛应用（`.fpk`）安装教程、升级/卸载与排障
- [`linux/README.md`](linux/README.md)：Linux 网关配置、ACL、Docker 与运维
- [`fnos/README.md`](fnos/README.md)：飞牛应用工程结构、`fnpack` 构建、测试与已验证范围
- [`windows/README.md`](windows/README.md)：Windows 客户端、登录桥、TUN 与安装包
- [`android/README.md`](android/README.md)：Android 客户端功能、配置与构建
- [`tools/ssh-management-tunnel.mjs`](tools/ssh-management-tunnel.mjs)：`AllowTcpForwarding no` 下的管理端口 SSH 隧道工具

## 安全注意事项

- `linux/config/config.json`、`windows/config.json`、飞牛应用 `config.json`、Android `key.properties`、keystore、登录 Cookie 和真实设备令牌都是本地私有文件，不要提交到仓库或粘贴到公开文档；仓库只提供 `config.example.json` 模板。**网关不再提供任何默认或公开示例设备令牌，旧公开示例令牌会被网关拒绝**；首次部署必须通过管理页完成首次安全设置，生成/设置独立随机访问密钥（至少 16 位），并只填写需要放行的内网目标网段与端口（默认不放行任何目标）。若生产网关过去使用过公开示例令牌/共享令牌，应视为已泄露并重新部署、更换独立密钥。
- 飞牛应用的配置位于应用数据共享目录 `fn-tunnel-gateway/config/config.json`（实测 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，也可经 `/var/apps/fn-tunnel-gateway/shares/config/config.json` 访问；首次安装/启动从无密钥、无 ACL 的公开模板生成，经首次设置后权限为 600），同样包含设备密钥与访问白名单，请勿公开或提交；打包产物只包含公开模板，不包含私有配置。首次安装后请立即完成网页首次设置并确认 `readyz` 变为 `ready`；网页设置完成后即锁定，不再提供修改入口。
- 管理端口 `18081` 仅绑定 NAS 本机 `127.0.0.1`（不对外提供隧道），请通过 NAS 本机或 SSH 隧道访问；**不要把 18081 暴露到公网**。飞牛应用 1.0.10 的「打开」入口通过飞牛统一网关 `/app/fn-tunnel-gateway`（需 NAS 登录、仅管理员可见，经 Unix Socket `target/app.sock` 转发）提供首次设置/锁定状态页，不监听 LAN 管理端口。对外网关端口由首次设置页选择并在 `0.0.0.0` 监听，仅提供 `/wisp/` 隧道；请通过设备密钥 + 显式 ACL 保护，并只通过受控防火墙/FN Connect/反向代理映射开放，公网使用 TLS 终止后的 `wss://`，首次设置完成前请勿开放端口。
- Windows 安装包中的登录助手使用 Windows DPAPI（当前用户）保存令牌与登录 Cookie；令牌不会写入日志或回显到页面。
- Android 端将登录 Cookie 保存在应用私有的 `shared_preferences` 中，并在隧道握手中发送；设备令牌同样不写入日志。
- 客户端对外连接必须使用 `wss://`（`ws://` 仅用于受信任的局域网调试）；网关的 TLS 由 FN Connect 入口终止。
- 虚拟网卡只应写入需要走隧道的内网网段，避免把客户端自身到网关的连接卷入隧道。
