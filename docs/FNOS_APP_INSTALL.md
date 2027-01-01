# 飞牛应用安装教程（FN Tunnel 网关 `.fpk`）

本教程面向飞牛 fnOS 用户，说明如何安装、首次设置、验证与重置 **FN Tunnel 网关 1.0.10**。示例中的 NAS 地址、用户名、卷号和 SSH 别名请替换为实际值。

- 应用名/容器名：`fn-tunnel-gateway`
- 应用版本：`1.0.10`
- 发布：GitHub Release [v1.2.10](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.10)
- 签名资产：`FNConnectTunnel-fnOS-1.0.10.fpk`，**120,616 字节**，SHA-256 `c056e2235bf01ba22d56b8cab36a554b17ca64f019fcc500330b065cf07cf77c`，`META-INF/signature.json` 为 RSA-SHA256，含 `checksums.json` 与 `developer.crt`
- 旧版 v1.2.3 / 应用 1.0.3（`0.0.0.0:18081` 单端口）已被本版本取代，请勿再用旧包提交审核或安装

## 1. 应用是什么

把 `linux/` 隧联网关封装为飞牛应用，安装后由 fnOS 启动官方 `node:20-alpine` 容器 `fn-tunnel-gateway`；Windows / Android 客户端经隧道访问你明确允许的内网目标。应用说明包含免费隧道、速率取决于 FN Connect、Windows / Android Release 下载页。

**1.0.10 的双监听安全模型：**

| 监听 | 绑定 | 用途 |
| --- | --- | --- |
| 管理口 | `127.0.0.1:18081`（仅 NAS 本机） | 首次设置页、`/api/setup`、`/healthz`、`/readyz`、锁定状态页；只在本机/SSH 隧道访问；**不提供隧道 WebSocket**（升级请求 404） |
| 对外网关端口 | `0.0.0.0:<在首次设置页选择>` | 仅提供 `/wisp/` 隧道 WebSocket；其他 HTTP 路径 404；设置前不监听 |

- `18081` 不再对外监听，不能作为客户端隧道入口，也不是「快捷访问」入口；请勿将其暴露到公网。
- 对外网关端口在首次设置页设置（1024–65535，不能是 18081，宿主机上必须空闲）；设置成功后立即对外监听。
- **设置后锁定**：网页不提供修改密钥/端口/策略的入口；忘记密钥/端口或要修改，只能**卸载并重新安装应用**（卸载钩子会删除 `config.json`，重装回到首次设置页）。
- 容器使用 **`network_mode: host`**：这是双监听所必需（管理口绑定宿主机回环 + 运行时选择的对外端口直接绑定宿主机；Docker 固定发布端口无法支持）。不创建自定义 Docker bridge/子网、不发布固定端口；容器仍为应用包用户（非 root）、只读根文件系统、`cap_drop: ALL`、`no-new-privileges`、tmpfs `/tmp`。
- 应用 **恢复飞牛应用「打开」入口**：`desktop_uidir=ui`、`desktop_applaunchname=fn-tunnel-gateway.main`、`service_port=0`、`checkport=false`；`app/ui/config` 使用飞牛**统一网关**（`gatewayPrefix=/app/fn-tunnel-gateway`、`gatewaySocket=app.sock`、`type=iframe`、`allUsers=false`）。容器把 Socket 创建在 `<TRIM_APPDEST>/app.sock`（真机 `/var/apps/fn-tunnel-gateway/target/app.sock`，属主应用包用户、权限 660）；点击「打开」后 fnOS 先校验 NAS 登录，再把 `/app/fn-tunnel-gateway/...` 经该 Unix Socket 转发给网关内部的同一管理页/API。**没有 Docker 快捷访问 18081、也没有固定隧道 TCP 端口**；客户端旧的自动发现不适用，仍需手工填写对外网关端口入口。
- 首次启动无密钥、无允许目标、无外部监听：`/readyz` 返回 `503 {"status":"setup_required"}`；设置完成后 `{"status":"ready"}`。
- 1.0.10 修复：经飞牛统一网关（`/app/fn-tunnel-gateway`）提交首次设置时，浏览器 `Origin` 与 fnOS 转发 `Host` 可能端口不同/被改写，旧严格比较会报「请求来源不被允许。」。现按主机名忽略端口比较并兼容 `X-Forwarded-Host`/fnOS 网关身份头；直接回环 `127.0.0.1:18081` 仍保留严格同源校验。
- 应用包不含任何默认/公开示例令牌字面量，也不含私有配置或真实令牌。

## 2. 前置条件

- 飞牛 fnOS（本次真机验证：fnOS 1.2.1202 x86_64）与可用的飞牛 Docker；能拉取 `node:20-alpine`（或配置了镜像加速）。
- 有管理员权限的飞牛账号（用于应用内的「打开」入口）；如需 CLI 安装/排查或备用管理通道，准备 SSH 访问 NAS 的方式。
- NAS 宿主机 `18081` 空闲（供管理口），并准备一个可用的对外网关端口（例如 `18082`，需空闲；最终由你在首次设置页填写）。
- **fnOS 默认禁用 SSH 端口转发**：`/etc/ssh/sshd_config.d/trim_sshd.conf` 中 `AllowTcpForwarding no`，因此标准 `ssh -L` 会被拒绝（`administratively prohibited`）。请使用仓库工具 `tools/ssh-management-tunnel.mjs`（通过 SSH 执行通道运行远程 `nc 127.0.0.1 18081`），它不改 NAS 的 sshd 配置，且本地仅监听 `127.0.0.1`。也可在 NAS 本机直接操作，或在允许转发时使用 `ssh -L`。工具需要本机 Node.js（构建/源码仓库自带环境）；SSH 建议使用密钥认证（浏览器可能打开多个 SSH 会话）。
- 需要从源码构建 `.fpk` 时：Node.js ≥ 20、官方 `fnpack` 1.3.4+、bash（测试需要）。

## 3. 构建 `.fpk`（可跳过）

可直接从 [Releases v1.2.10](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.10) 下载已签名 `FNConnectTunnel-fnOS-1.0.10.fpk`，跳过本节。

```powershell
# PowerShell（Windows）；fnpack 可执行文件按实际位置设置
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'
node scripts/build-fpk.mjs          # 未签名调试包：fnos/dist/fn-tunnel-gateway-1.0.10.fpk
# 已按官方流程 fnpack cert import 导入开发者证书后：
node scripts/build-fpk.mjs --sign   # 签名包
```

```bash
# bash（Linux / macOS）
cd fnos
FNPACK_BIN=/path/to/fnpack node scripts/build-fpk.mjs --sign
```

构建会把 `linux/` 运行时同步到 `fnos/app/gateway/`（生成目录，不提交私有配置），调用 `fnpack` 打包，产物在 `fnos/dist/`。签名规范见[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)，上架见[上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)。默认 `--nosign` 仅供本地调试；面向他人分发请使用签名包与开发者中心审核版本。

## 4. 安装到飞牛

### 方式 A：应用中心手动安装

1. 把 `FNConnectTunnel-fnOS-1.0.10.fpk` 上传到 NAS 或可直接选择的存储位置；
2. 打开飞牛「应用中心 → 手动安装」，选择该 `.fpk`（Release 资产为签名包；自行构建的未签名调试包会提示未经验证，确认来源可信后继续）；
3. 安装完成后应用应显示 `1.0.10`，容器 `fn-tunnel-gateway` 自动运行；在应用中心/桌面点击本应用「打开」应看到首次设置页（需 NAS 登录，管理员入口），也可用 SSH 隧道访问 `127.0.0.1:18081` 验证。

### 方式 B：SSH + `appcenter-cli`

```bash
# 把 .fpk 上传到 NAS 的 /tmp 后，以 root 或在 OfficialAppUsers 组内执行（必要时 sudo）
appcenter-cli install-fpk /tmp/FNConnectTunnel-fnOS-1.0.10.fpk
appcenter-cli list | grep fn-tunnel-gateway
appcenter-cli start fn-tunnel-gateway      # 若未自动启动
```

本地安装时 CLI 可能提示 `Accepting package signature risk for local application`，确认包来源可信后继续即可。`install-fpk` **不会覆盖升级已安装应用**；CLI 下换版本请先 `appcenter-cli uninstall fn-tunnel-gateway` 再安装。

### 安装后目录

- 应用安装目录：`/var/apps/fn-tunnel-gateway`（运行时、脚本、入口等）；
- 配置共享目录：`<存储卷>/@appshare/fn-tunnel-gateway/config`（实测 `<存储卷>/@appshare/fn-tunnel-gateway/config`，`/var/apps/fn-tunnel-gateway/shares/config` 为软链）；首次安装/启动从模板生成 `config.json`（权限 644、无密钥），首次设置成功后权限 600；
- 应用容器：`docker ps --filter name=fn-tunnel-gateway`；日志：`docker logs fn-tunnel-gateway`。

## 5. 首次设置（只能从 NAS 本机或 SSH 隧道访问）

安装后应用自动启动，此时：

- `18081` 只监听 `127.0.0.1`，从其他主机（包括 LAN）无法连接；
- 对外端口尚未监听；`/` 显示「FN Tunnel 网关 · 首次安全设置」页；`/readyz` 返回 `503 {"status":"setup_required"}`；模板 `listen=127.0.0.1:18081`、`gateway.port=0`、`devices=[]`、`allowed_targets=[]`、`allow_unsafe_targets=false`。

### 5.1 打开首次设置页（两种方式）

**首选：在飞牛应用中心/桌面点击本应用「打开」。** 1.0.10 的入口使用飞牛统一网关（`/app/fn-tunnel-gateway`），先校验 NAS 登录（入口仅管理员可见），再经 `/var/apps/fn-tunnel-gateway/target/app.sock` 转发到设置页；页面资源与 API 使用相对路径，支持在 `/app/fn-tunnel-gateway/` 下完成首次设置、锁定与再次提交 409。安装后应用处于首次设置状态时，点击「打开」应直接看到「首次设置」表单；完成设置后同一入口显示锁定状态页。若平台提示需要登录、403 或无权限，请使用管理员账号并从应用中心/桌面入口进入（不要直接拼接旧 18081 地址）。

**备用：SSH 隧道或 NAS 本机访问回环 18081。** 使用自己的 SSH 别名或 `user@host` 替换下方 `fn`；`--ssh` 省略时为 `fn`：

```powershell
node tools/ssh-management-tunnel.mjs --ssh fn --local-port 18081
```

看到 `Management tunnel ready: http://127.0.0.1:18081/` 后，保持该窗口运行，在浏览器打开 <http://127.0.0.1:18081/>。工具只在电脑 `127.0.0.1:18081` 监听，通过 SSH 连接到 NAS 的 `127.0.0.1:18081`；按 Ctrl+C 停止。若你的 SSH 服务器允许转发，也可以直接：

```bash
ssh -L 18081:127.0.0.1:18081 fn
```

> `18081` 仍只监听 NAS 本机 `127.0.0.1`（不向 LAN 开放）；应用「打开」入口经 fnOS 统一网关（需登录）提供同一页面。若本机 `18081` 被占用，用 `--local-port 28081` 并打开 `http://127.0.0.1:28081/`。若浏览器提示 403/连接被重置，请确认工具窗口仍在运行且 SSH 认证成功。首次设置完成后页面锁定；忘记或修改密钥/端口只能卸载重装应用。

### 5.2 首次设置页字段

1. **设备密钥**：至少 16 位可见 ASCII 且无空白；可手输强随机密钥、点「随机生成」，或留空由服务端生成 32 字节随机密钥；公开示例令牌会被拒绝。密钥只在成功时显示一次，请立即保存并填入客户端「设备令牌」。
2. **对外网关端口**：1024–65535 的整数，不能是 18081，必须在 NAS 上可用。端口已被占用或无法绑定时会返回错误且不写配置，可换一个端口重试；成功后该端口立即在 `0.0.0.0` 监听，仅提供 `/wisp/` 隧道。
3. **允许访问的目标网段**：IP/CIDR，多行或逗号分隔。留空表示不允许访问任何内网目标；`0.0.0.0/0`、`::/0` 会被拒绝；最多 64 个。
4. **允许的 TCP / UDP 端口**：各有一个下拉选择，默认「全部端口（all）」；选择「自定义端口」才会显示输入框，填写逗号/空白分隔的 1–65535 端口（例如 `80,443` / `53,5353`）。只选自定义却不填写端口会提示错误；填了目标但两个协议都选择 all 是允许的，不再因为默认输入框为空而报「至少需要填写 TCP 或 UDP 端口之一」；只填端口不填目标仍会被拒绝。

点击「完成首次设置并锁定」后：页面隐藏表单并显示密钥（只显示一次）与对外端口；`config.json` 以原子替换写入并设为 600，含 `authorization.devices=[{device_id:"dev-main",token}]`、`gateway.port`、显式 `allowed_targets`、`allow_unsafe_targets=false`、`setup.completed=true`；ACL 与配置即时生效、外部端口立即监听、`/readyz` 变为 `200 {"status":"ready"}`；页面永久锁定，再次 `POST /api/setup` 返回 `409 already_setup`。

> 设置前不要在防火墙/FN Connect 开放任何端口；不要将管理口 18081 或明文外部端口无保护地暴露到公网。

### 5.3 忘记密钥/端口或要修改

网页不提供修改入口。**只能卸载并重新安装应用**：

- 卸载 1.0.10 会移除应用/容器/应用目录，并由 `uninstall_init`/`uninstall_callback` 删除共享目录中的 `config.json`；
- 重新安装 1.0.10 后会回到首次设置页（`readyz=503 setup_required`、仅 `127.0.0.1:18081`），再按 5.2 设置新的密钥/对外端口/目标；密钥和 ACL 需重新录入，旧值不会保留；
- 升级/换版本：`upgrade_init`/`upgrade_callback` 不改写已有 `config.json`；若旧配置来自 1.0.3（或卸载 1.0.3 后重装 1.0.10 保留了旧配置），因缺少 `gateway.port`，新版本也会进入首次设置页（旧 `listen 0.0.0.0:18081` 自动迁移为 `127.0.0.1:18081`）；重新提交会写入新的端口/密钥/目标。直接卸载 1.0.10 重装则从头开始。
- 若从旧版本升级前想保留旧配置，可自行以最高权限备份 `config.json`；恢复旧配置属于高级/不受支持操作，应用不提供网页恢复入口。

## 6. 验证

在 NAS 本机（或通过 SSH 命令）验证：

```bash
# 管理口仅回环
ss -ltn | grep -E ':(18081|18082)\b'    # 设置前仅 127.0.0.1:18081；设置后多出 0.0.0.0:<对外端口>
curl http://127.0.0.1:18081/healthz     # {"status":"ok"}
curl http://127.0.0.1:18081/readyz      # 设置前 503 {"status":"setup_required"}；设置并监听后 {"status":"ready"}
docker ps --filter name=fn-tunnel-gateway        # Up (healthy)
docker logs --tail 30 fn-tunnel-gateway
```

从另一台电脑验证（把 `<NAS LAN IP>` 换成 NAS 局域网 IP，把 `<对外端口>` 换成所选端口，如 `18082`）：

- `http://<NAS LAN IP>:18081/` 应无法连接（`curl` 退出码 7 / 连接被拒绝或超时）；
- `http://<NAS LAN IP>:<对外端口>/` 应能建立 TCP/HTTP 连接但返回 `404 not found`（该端口只提供 `/wisp/` 隧道）；`/healthz`、`/api/setup` 在该端口也返回 404；
- 客户端用正确设备密钥连接 `ws://<NAS LAN IP>:<对外端口>/wisp/` 应握手成功并收到 `STATE READY`；错误密钥/公开示例令牌返回 HTTP 403；`ws://<NAS LAN IP>:18081/wisp/` 在 LAN 上不可达/被拒；
- 真实浏览器（经 SSH 隧道）测试：首次设置页含「首次安全设置」、对外端口输入框与 SSH 提示；提交后密钥与输入一致且只显示一次；刷新后显示锁定页与 `对外隧道端口：<端口>`。

## 7. 对外网关端口、FN Connect 与客户端接入

1.0.10 的 `service_port=0` 只用于飞牛统一网关「打开」入口，**不是隧道服务端口**；应用不提供 Docker 快捷访问 18081，也不会把所选对外端口自动映射到 FN Connect。你需要自行让所选对外端口可从客户端网络访问：

- **局域网**：`ws://<NAS LAN IP>:<对外端口>`（路径 `/wisp/`）；适合受信任网络调试。客户端有内网保护，检测到同一局域网时会拒绝启动隧道，因此跨网段/外网使用需配置真正的对外入口。
- **外网**：在 FN Connect / 反向代理 / 路由器/防火墙中把 TLS 入口映射到 NAS 的 `0.0.0.0:<对外端口>`（例如反向代理把 HTTPS/WSS 终止后转发到该端口；FN Connect 能否映射自定义端口取决于平台能力与你的配置，应用无法代配）。客户端「网关连接」→「隧道入口」填写 `wss://<你的入口>`（端口按映射填写），路径 `/wisp/`；**不要把明文 `ws://` 端口直接暴露到公网**。
- **客户端**：Windows / Android 打开「网关连接」→「隧道入口」手工填写入口并保存；「设备令牌」填写首次设置页密钥。旧 Docker 快捷访问 18081 自动发现不适用于 1.0.10（`v1.1.0` 客户端二进制是旧构建，仍会自动尝试 18081 并内置旧默认令牌；连接 1.0.10 必须手动改入口/令牌，或等待后续重新构建的客户端发行版）。
- 客户端登录后如仍会自动发现旧入口并覆盖手工值，请先不要依赖自动发现流程；确保最终保存的入口为对外端口地址。FN Connect 登录/Cookie 与内网保护机制仍按客户端原有逻辑工作。

## 8. 升级、卸载与从 `linux/` 切换

```bash
# 查看版本/状态
appcenter-cli list | grep fn-tunnel-gateway
# 卸载（1.0.10 会清除 config.json）
appcenter-cli uninstall fn-tunnel-gateway
# 重新安装（全新首次设置）
appcenter-cli install-fpk /tmp/FNConnectTunnel-fnOS-1.0.10.fpk
```

- 应用中心界面/商店触发的覆盖升级由 fnOS 管理，本轮未真机验证；CLI `install-fpk` 不会覆盖已安装应用。
- 若此前用 `linux/` Docker Compose 部署过网关：先在原部署目录 `docker compose down`（或停止/删除 `fn-tunnel-gateway` 容器）释放 `18081` 与容器名，再安装本应用；反向切换时卸载本应用并确认 `18081`/容器名释放后再启动 Compose。两种方式不要同时运行。
- 卸载前如确需保留配置，请自行以最高权限备份 `config.json`；应用不提供网页导入/修改入口。

## 9. 排障

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 从电脑打不开 `http://<NAS IP>:18081/` | 正常：18081 只绑定 NAS 本机回环 | 使用本机或 `tools/ssh-management-tunnel.mjs` / 允许的 `ssh -L` 隧道访问 `http://127.0.0.1:18081/` |
| `ssh -L` 隧道建立后浏览器连接重置、SSH 日志 `open failed: administratively prohibited` | fnOS 默认 `AllowTcpForwarding no` | 使用 `tools/ssh-management-tunnel.mjs`；或由管理员自行修改 sshd 配置（应用不修改系统配置） |
| 首次设置提交提示端口无法监听/已被占用 | 对外端口已被其他服务占用（含旧容器/旧网关） | 换一个空闲端口；用 `ss -ltn` 检查；注意不能选 18081 |
| `readyz=503 setup_required`、外部端口未监听 | 尚未完成首次设置，或旧配置缺少 `gateway.port` | 经本机/SSH 隧道完成设置页；从 1.0.3 升级时需补设对外端口 |
| `readyz=503 gateway_unavailable` | 配置已设置但外部监听未成功/已停止 | 查看 `docker logs fn-tunnel-gateway`，确认对外端口未被其他进程占用，重启应用 |
| 设置后不记得密钥/端口或要修改 | 网页锁定，卸载重装是唯一支持的重置方式 | `appcenter-cli uninstall fn-tunnel-gateway` 后重新安装；1.0.10 卸载会删 `config.json`，重装回到首次设置页 |
| 重装后仍直接进入锁定状态 | 用了旧版本应用（卸载钩子不删配置）或未卸载直接覆盖 | 确认安装的是 1.0.10；卸载后检查 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json` 是否残留，必要时以最高权限移除旧配置后再安装 |
| 客户端一直找不到网关/仍尝试 18081 | 应用不提供 Docker 快捷访问或固定隧道端口，旧自动发现不再适用 | 在客户端「网关连接」→「隧道入口」手工填写 `ws://<NAS>:<对外端口>` 或你的 `wss://` 映射入口；核对路径 `/wisp/` |
| 客户端连接 403 | 令牌与首次设置密钥不一致、用了旧公开示例令牌、或入口指向错误端口 | 核对「设备令牌」和入口；旧客户端内置令牌不会生效，手工填写新密钥 |
| 外部端口从 LAN 可达但外网不可达 | 1.0.10 不自动创建 FN Connect/路由器映射 | 自行配置 FN Connect/反代/防火墙/端口转发到 `0.0.0.0:<对外端口>`；验证 TLS；不要在 WAN 明文暴露端口 |
| 应用安装失败/端口检测相关 | manifest `service_port=0`（统一网关入口，不是 TCP 端口）、`checkport=false`，应用自身负责 18081/对外端口校验 | 检查应用中心日志与 `docker logs fn-tunnel-gateway`；确认 18081 未被旧容器占用 |
| 点击应用「打开」失败/提示需要登录/页面空白 | 统一网关入口需 NAS 登录且仅管理员可见；Socket 未创建或挂载失败；旧版本没有该入口 | 用管理员账号从应用中心/桌面入口进入；检查 `docker logs fn-tunnel-gateway` 有 `ui_socket.listen`、`/var/apps/fn-tunnel-gateway/target/app.sock` 存在且属主应用包用户、权限 660；必要时重启应用或重装 1.0.10。也可用 SSH 隧道访问 `127.0.0.1:18081` 作为备用 |
| 容器日志 `EACCES` 写配置 | 共享目录权限问题 | 确认 `<存储卷>/@appshare/fn-tunnel-gateway/config` 对应用包用户可写；重装前避免手动破坏属主 |
| 启动报 `read-only file system` / `make mountpoint "/app/config"` | 应用包缺少 `gateway/config` 空目录挂载点 | 1.0.0 起已修复并持续测试；用本仓库构建/Release 的 1.0.10 重新安装 |
| 日志提示配置无效/JSON 错误 | 手工修改 `config.json` 出错（非支持路径） | 卸载重装重置；或自行恢复有效备份后重启。不要直接编辑正在使用的配置 |
| 发现仍有 `0.0.0.0:18081` 监听 | 旧 1.0.3/旧 Compose 容器或其他服务占用 | 卸载旧应用/停止旧容器，确认 `ss -ltn` 只有 127.0.0.1:18081 与所选对外端口；再安装 1.0.10 |

查看日志：`docker logs --tail 50 fn-tunnel-gateway`；应用中心 CLI：`appcenter-cli list`、`appcenter-cli uninstall fn-tunnel-gateway`、`appcenter-cli install-fpk ...`。`appcenter-cli` 需要 root 或 `OfficialAppUsers` 组权限；普通用户请按飞牛文档使用 `sudo`。

## 10. 已验证范围（如实说明）

**2027-01 真机验证（fnOS 1.2.1202 x86_64，最终签名包 1.0.10，SHA-256 `c056e2…f77c`）：**

- 全新安装：应用 `1.0.10 / running`、容器 `Up (healthy)`、`network_mode=host`、非 root/只读/`cap_drop=[ALL]`；启动日志 `server.listen 127.0.0.1:18081 setupRequired=true gatewayPort=0`、`ui_socket.listen path=/target/app.sock prefix=/app/fn-tunnel-gateway`、`gateway.not_listening`；`readyz=503 setup_required`，模板 `listen=127.0.0.1:18081`、`gateway.port=0`、`devices=0`、`allowed_targets=[]`、`allow_unsafe=false`。
- `ss -ltn` 设置前仅 `127.0.0.1:18081`，没有 `0.0.0.0:18081`/18082；Windows 从 LAN 访问 `<NAS LAN IP>:18081` 失败；设置前 `<NAS LAN IP>:18082` 不通。
- 安装后 `/var/apps/fn-tunnel-gateway/target/app.sock`（即 `<存储卷>/@appcenter/fn-tunnel-gateway/app.sock`）由容器以应用包用户创建，权限 660；`/var/apps/fn-tunnel-gateway/target/ui/config` 包含 `gatewayPrefix=/app/fn-tunnel-gateway`、`gatewaySocket=app.sock`、`url=/app/fn-tunnel-gateway/`、`allUsers=false`；无 Docker 快捷访问 18081。
- 通过挂载的 Socket（Node `http.request({socketPath})`）实测：`GET /app/fn-tunnel-gateway` → 308 `Location: /app/fn-tunnel-gateway/`；`GET /app/fn-tunnel-gateway/` → 200 首次设置页（`首次安全设置`、`id="gateway-port"`、相对 `setup.js`）；`/app/fn-tunnel-gateway/setup.js` → 200 且 `fetch('api/setup')`；错误 Origin 的 POST → 403；合法 POST `/app/fn-tunnel-gateway/api/setup`（旧私有 23 位密钥、旧三条 RFC1918 all 目标、对外端口 18082）→ 200，密钥与旧配置一致、`allowedTargets=3`；随后 `GET /app/fn-tunnel-gateway/` → 200 锁定页及 `对外隧道端口：<code>18082</code>`、相对 `index.js`；再次 POST → 409；`/readyz` → 200 ready。
- 设置后：`config.json` 权限 600、`gateway.port=18082`、`allowed_targets` 与旧配置完全一致、`allow_unsafe=false`、`setup.completed=true`、`devices=1`（`dev-main`）、token 与旧配置一致（未输出密钥）；`ss -ltn` 为 `127.0.0.1:18081` + `0.0.0.0:18082`。
- 外部端口：Windows 访问 `<NAS LAN IP>:18082` 可达，`/`、`/healthz`、`/api/setup` 404；容器内 `ws` 连接 `ws://<NAS LAN IP>:18082/wisp/` 旧密钥收到 `STATE code=0 (READY)`，错误令牌/公开示例令牌 403；管理口 `ws://127.0.0.1:18081/wisp/` 404。
- 重启容器：`ui_socket.listen path=/target/app.sock`、`server.listen 127.0.0.1:18081 setupRequired=false gatewayPort=18082`、`gateway.listen 0.0.0.0:18082`；Socket 重新创建、两个监听恢复、`readyz=ready`、Socket 上 `/app/fn-tunnel-gateway/` 仍显示锁定页。
- 卸载 1.0.4/1.0.10 实测：卸载后应用/容器/监听消失，`<存储卷>/@appshare/fn-tunnel-gateway/config/config.json` 被卸载钩子删除；重装 1.0.10 回到首次设置状态、仅 `127.0.0.1:18081`、Socket 重新创建。
- 本轮未用真实管理员浏览器点击飞牛应用中心/桌面的「打开」，但已验证 fnOS 入口配置、Socket 权限、`/app/fn-tunnel-gateway` 路由全流程与重启恢复；实际点击需在飞牛界面由管理员确认。验证完成后已卸载重装 1.0.10：**当前 NAS 处于首次设置状态**（仅 `127.0.0.1:18081`，无 18082 监听；Socket 上 `/app/fn-tunnel-gateway/` 显示首次设置表单），便于在飞牛应用「打开」中直接确认首屏；旧配置临时备份保留供按需恢复。

**自动化测试（最终运行）：** Linux 网关 54/54（新增统一网关 Socket/前缀/相对资源/Origin/首次设置端到端）；fnOS 应用 17/17（新增 app/ui 统一网关入口、manifest/Compose/Socket 路径、运行时 `/app/fn-tunnel-gateway/` 设置流程）；`tests/ssh-management-tunnel.test.mjs` 3/3；Windows 194/194、Android 94/94；未重新打包客户端二进制。

**尚未验证 / 限制：**

- 真实管理员在飞牛应用中心/桌面点击「打开」的浏览器可视化交互（需登录会话；本轮通过 Socket 直连验证了该入口的后端全流程；当前旧配置仍需在界面确认后才会看到锁定页；要看到首次设置页需卸载重装并在配置前点击）。
- FN Connect/路由器/防火墙把所选对外端口映射到公网的端到端可达性、TLS 终止与真实外网客户端连接；本次只验证了 NAS `0.0.0.0:18082` 在 LAN 可达；
- 真实 Windows/Android 客户端连接 1.0.10 网关的完整流程与自动发现失效后的手工入口体验；`v1.1.0` 客户端二进制未重建，自动发现仍围绕 18081（不适用 1.0.10），旧二进制内置旧默认令牌；需手工填写入口与密钥；
- 应用中心图形界面手动安装/覆盖升级、应用商店 1.0.10 复审结果；
- ARM（platform=all；x86_64 真机）与 Windows UAC/Wintun、Android 真机 VPN 等客户端项（详见客户端 README）。

## 11. 官方参考

- [飞牛应用开发指南](https://developer.fnnas.com/docs/guide/)
- [快速开始](https://developer.fnnas.com/docs/category/%E5%BF%AB%E9%80%9F%E5%BC%80%E5%A7%8B/)
- [fnpack CLI](https://developer.fnnas.com/docs/cli/fnpack/)
- [应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)
- [上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)
- [应用入口](https://developer.fnnas.com/docs/core-concepts/app-entry/)
- [测试应用/FAQ](https://developer.fnnas.com/docs/quick-started/test-application/)
