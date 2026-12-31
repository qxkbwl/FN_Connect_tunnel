# FN Connect Tunnel

通过飞牛 FN Connect 的 HTTPS/WSS 入口，把外网客户端接入家中局域网的三端隧道方案：

- `linux/`：Linux 网关（Node.js），部署在飞牛 NAS 的 Docker 中，负责鉴权、ACL 校验和流复用。
- `fnos/`：飞牛 fnOS 应用（`fnpack` 打包为 `.fpk`，可在应用中心一键安装），把 `linux/` 网关封装为原生应用入口；`linux/` 网关完整保留，两种部署方式二选一。详见「[飞牛应用（.fpk）安装](#二飞牛应用fpk安装新增可选)」与 [`docs/FNOS_APP_INSTALL.md`](docs/FNOS_APP_INSTALL.md)。
- `windows/`：Windows 客户端（Node.js 核心 + 本地控制页 + WebView2 登录窗口 + Wintun 虚拟网卡）。
- `android/`：Android 客户端（Flutter + VpnService 虚拟网卡）。

三端共用 [`docs/PROTOCOL.md`](docs/PROTOCOL.md) 的二进制 WebSocket 隧道协议。

---

## 新手教程

按下面四步完成配置。Windows 与 Android 的操作入口名称略有差异，均已分别标注。

Android 与 Windows 客户端都提供左侧菜单，顶部有菜单展开/收起按钮，菜单顺序依次为「状态」「FN Connect 登录」「网关连接」「代理与转发」「新手教程」。Android 端默认完全收起隐藏左侧菜单，点击菜单按钮后以抽屉浮层展开，选择页面后自动收起；Windows 端左侧为可折叠/展开的侧栏。修改后的配置会自动保存并生效，没有逐页保存按钮。

> **重要：网关容器的名称必须保持为 `fn-tunnel-gateway`。**
> 不要用 `docker rename` 修改容器名，也不要修改 `linux/compose.yaml` 中的 `container_name`。
> 客户端登录后会自动打开飞牛 Docker、识别名为 `fn-tunnel-gateway` 的容器并读取其「快捷访问」入口；
> 容器改名后自动识别会失败，只能手工填写网关入口地址。

### 第一步：部署网关并获取隧道入口

先按下文「部署教程」部署网关：可选择原有 `linux/` Docker Compose 方式，或新增的飞牛应用 `.fpk` 方式（二选一），并保持容器名为 `fn-tunnel-gateway`。部署后必须先在网关网页完成**首次安全设置**：设置独立访问密钥（至少 16 位，不提供任何默认/公开示例令牌）并明确填写允许访问的目标网段与端口（默认不放行任何内网目标）；设置前网关处于待设置状态，`/readyz` 返回 `503 setup_required`，隧道不可用。设置完成后网页锁定，密钥只显示一次。请同时确认已在 FN Connect/防火墙开放或映射 `18081` 端口，且不要将 `18081` 直接暴露到公网；首次设置完成前请勿开放端口。客户端登录成功后会自动获取该网关的 FN Connect 入口；如需手工填写，入口地址的获取规则是：

```text
wss://<Docker 容器 ID>-0.<FN ID>.5ddd.com
```

即：Docker 容器 ID 后面加上 `-0`，再拼接已设置的 FN ID 域名。

示例（Docker 容器 ID 为 `abcdef123456`，FN ID 为 `example-fn-id`）：

```text
wss://abcdef123456-0.example-fn-id.5ddd.com
```

> 也可以在外网直接打开飞牛网页，点击对应的 FN Connect 入口获取 FN 地址。

- **Windows**：通常登录后会自动回填「网关连接」→「隧道入口」；也可打开「网关连接」→「隧道入口」手工填入上面的 `wss://...` 地址，获取到的 `http://` / `https://` 地址会自动转换为 `ws://` / `wss://`（登录页地址保持不变）。修改后会自动保存并生效。
- **Android**：通常登录后会自动获取并填入「网关连接」页的网关入口地址，`http://` / `https://` 地址会自动转换为 `ws://` / `wss://`（登录页地址保持不变）。所有修改都会自动保存并生效，没有逐页保存按钮。
- 路径保持默认的 `/wisp/` 即可。

### 第二步：填写登录页地址与设备令牌

登录页地址是飞牛的默认登录地址，也就是 FN 设置的地址：

```text
https://5ddd.com/<FN ID>
```

示例：

```text
https://5ddd.com/example-fn-id
```

设备令牌**没有默认值**，也不再提供公开示例令牌（旧的公开示例令牌 `fn-tunnel-demo-token` 已被网关拒绝）。请把首次安全设置页显示/设置的独立访问密钥填入 Windows / Android 客户端的「设备令牌」；该密钥仅在首次设置成功时显示一次，请立即保存。若后续通过 SSH 编辑 `config.json` 增加了设备，请把对应 `authorization.devices[].token` 填入相应客户端。

登录页地址在使用过程中保持不变；登录后自动发现的网关入口只会更新 `entryUrl`（Windows `loginBridge.url` / `approvedOrigin` 不会被改写）。

- **Windows**：打开左侧「FN Connect 登录」，在「飞牛登录页地址」与「设备令牌」中完成配置；修改后会自动保存，没有逐页保存按钮。
- **Android**：打开左侧「FN Connect 登录」→「登录设置」填写「登录页地址」，并在「FN Connect 登录」→「设备令牌」核对设备令牌；修改后会自动保存，没有逐页保存按钮。

### 第三步：打开飞牛登录页并确认连接

- **Windows**：打开「FN Connect 登录」→ 点击「打开飞牛登录页」，在弹窗中完成飞牛账号登录。登录成功后客户端会自动打开飞牛 Docker 中的 `fn-tunnel-gateway` 容器，通过「快捷访问」获取网关入口并自动回填「网关连接」→「隧道入口」（HTTPS 入口自动转为 `wss://`，自动保存生效），随后访问入口站点保存 Cookie 并自动关闭登录窗口，自动连接网关并跳到「状态」页。若超时未自动关闭，可手动打开该容器的「快捷访问」。隧道显示「已连接」即正常；若设备令牌被网关以 403 拒绝，客户端不会使用任何内置或公共令牌回退，请重新完成 FN Connect 登录或在「FN Connect 登录」中核对你在首次设置页设置的密钥。
- **Android**：打开「FN Connect 登录」→ 点击「打开飞牛登录页」完成网页登录，成功后不要立即关闭网页。客户端会自动打开飞牛 Docker 中的 `fn-tunnel-gateway` 容器，通过「快捷访问」获取网关地址并自动填入「网关连接」；获取到的 HTTPS 地址会自动转换为 `wss://`，随后自动访问入口站点保存登录 Cookie，完成后自动关闭网页并跳转到「状态」页面、自动连接网关。隧道状态显示 `READY` 即连接正常。若提示 403，请重新打开登录页完成登录，或核对登录状态与设备令牌。

> 登录完成后的自动连接同样受内网检测约束：若检测到设备与网关处于同一内网（或分流路由与本机网段重叠），自动连接会被拦截并提示「已经在内网，不能启动隧道服务」。

### 第四步：启动虚拟网卡并设置路由网段

只把你需要走隧道的内网网段写进路由列表，其余流量不受影响。客户端的「虚拟网卡开关」同时控制隧道网关与虚拟网卡：开启时自动连接隧道网关并启动虚拟网卡，关闭时自动停止虚拟网卡并断开隧道网关，没有单独的「连接/断开」隧道网关按钮。两个客户端启动时默认不自动连接、也不自动启动隧道或虚拟网卡，由该主开关触发。

- **Windows**：Windows 客户端的虚拟网卡功能受 `config.json` 的 `tun.enabled` 控制，默认 `false`（此时控制页隐藏 TUN 开关并显示已禁用）；需要 TUN 时请在 `config.json` 设 `tun.enabled: true` 后重启客户端。启用后打开「状态」→「虚拟网卡服务」，在「路由网段」中填写需要的网段（例如 `192.168.1.0/24`），修改后会自动保存；然后点击大号「虚拟网卡开关」开启。首次启动 TUN 会弹出一次管理员权限确认（UAC），用于安装常驻服务（服务绑定 `%LOCALAPPDATA%\FNTunnel` 下的安装文件，不再绑定源码目录）；之后开启/关闭不再提权。`tun.autoStart` 默认 `false`；仅当显式设为 `true`、TUN 已启用且已安装服务并通过内网检测时，客户端启动会自动启动虚拟网卡（仍不会自动连接网关，也不会弹 UAC；旧服务路径不符时会提示，点击开关后再经 UAC 重建服务）。
- **Android**：在「状态」页的「虚拟网卡（TUN）」中填写分流路由（CIDR，逗号分隔，例如 `192.168.1.0/24`），然后点击「虚拟网卡开关」并授予系统 VPN 权限。路由修改会自动保存，重启应用后仍保留；当前 Android 端仅转发 TCP。

> **内网检测**：客户端检测到网关入口位于当前局域网同一网段，或分流路由与本机局域网网段重叠时，会拒绝启动隧道并提示固定文案「已经在内网，不能启动隧道服务」（可带括号详情）；登录完成后的自动连接同样会被拦截，不能绕过。

---

## 部署教程

### 一、部署 Linux 网关（飞牛 NAS Docker）

1. 准备配置：公开克隆不包含可直接启动的 `linux/config/config.json`（该文件含私有密钥并被 `.gitignore` 忽略）。请从模板创建配置；模板**故意不含任何设备密钥**，且 `allowed_targets` 为空（默认不放行任何内网目标），首次启动后进入待设置状态，需要你在网关网页完成首次安全设置：

```bash
cd linux
cp config/config.example.json config/config.json
```

配置模板默认值：

- `listen`：`0.0.0.0:18081`（仅容器内监听；Compose 绑定 `${NAS_LAN_IP:-127.0.0.1}:18081`，不要将 `18081` 直接暴露公网）
- `path`：`/wisp/`
- `authorization.required`：`true`
- `authorization.devices[]`：空数组（待首次设置）；**旧的公开示例令牌会被网关拒绝，设备密钥至少 16 位且不得使用公开示例值**。首次设置页会创建独立随机密钥（留空自动生成，或你手动设置）；如后续需要多设备，可在 SSH 中向 `authorization.devices[]` 添加每设备独立令牌
- `policy.allowed_targets[]`：空数组（**默认拒绝全部内网目标**）；只允许你在首次设置页或 `config.json` 中明确填写的目标网段与端口
- `policy.allow_unsafe_targets`：`false`（除非明确需要访问回环/链路本地地址）

2. 构建并启动容器（在 NAS 上执行；先按上一步创建并编辑 `config/config.json`）：

```bash
docker build -t fn-tunnel-gateway:1.0.0 .
NAS_LAN_IP=192.168.1.10 docker compose up -d --build
```

PowerShell 写法：

```powershell
$env:NAS_LAN_IP = '192.168.1.10'
docker compose up -d --build
```

`compose.yaml` 默认把容器名固定为 `fn-tunnel-gateway`，监听在 `${NAS_LAN_IP:-127.0.0.1}:18081`，挂载宿主机 `./config:/app/config:rw`（首次设置需写回密钥与访问策略；容器仍是只读根目录、`cap_drop: ALL`、`no-new-privileges`），示例中的 `192.168.1.10` 请替换为你的 NAS 局域网 IP。宿主机 `./config` 目录需对容器内 `node` 用户（UID 1000）可写；镜像只包含 `config.example.json`，不会打包真实密钥或私有配置。

> **不要修改容器名。** `compose.yaml` 的 `container_name` 必须保持 `fn-tunnel-gateway`；使用 `docker run` 时 `--name` 也必须是 `fn-tunnel-gateway`，部署后不要执行 `docker rename`。Windows / Android 客户端登录后依赖这个固定名称在飞牛 Docker 中自动识别网关容器，改名会导致自动获取网关地址失败。

3. **首次安全设置（必须）**：浏览器打开 `http://<NAS LAN IP>:18081/`（或飞牛应用入口），在「首次安全设置」页输入或随机生成至少 16 位独立访问密钥，并按需填写允许访问的目标网段与 TCP/UDP 端口（留空表示不允许任何内网目标；不要填 `0.0.0.0/0` 或 `::/0`）。设置成功后密钥只显示一次、网页立即锁定，不再提供网页修改入口；后续如确需调整请通过 SSH 编辑 `config.json` 并重启容器。设置前 `curl .../readyz` 返回 `503 {"status":"setup_required"}`，设置后返回 `{"status":"ready"}`。
4. 在飞牛 FN Connect 中为网关配置映射，目标指向 NAS 的 `18081` 端口；TLS 由 FN Connect 入口终止，不要把 `18081` 明文暴露到公网。映射后客户端登录会自动获取 `wss://<Docker 容器 ID>-0.<FN ID>.5ddd.com` 入口（容器名必须保持 `fn-tunnel-gateway`）。首次设置完成前不要开放端口；首次设置页也会提示开放/映射 `18081` 与勿公网暴露。

5. 验证网关健康状态：

```bash
curl http://192.168.1.10:18081/healthz   # 期望 {"status":"ok"}
curl http://192.168.1.10:18081/readyz    # 首次设置前 503 setup_required；设置完成后 {"status":"ready"}
```

查看日志：

```bash
docker logs --tail 50 fn-tunnel-gateway
```

更详细的字段说明与联调记录见 [`linux/README.md`](linux/README.md) 和 [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md)。

### 二、飞牛应用（.fpk）安装（新增，可选）

`fnos/` 新增了一个符合[飞牛应用开放平台](https://developer.fnnas.com/docs/guide/)规范的飞牛应用 **FN Tunnel 网关**：用官方 `fnpack` 打包成 `.fpk`，在飞牛「应用中心 → 手动安装」即可一键部署，由 fnOS 托管网关容器的启停。**原有 `linux/` 网关保持不变**，两种方式二选一，不要同时运行。

应用要点：应用名与容器名均为 `fn-tunnel-gateway`（客户端自动发现逻辑不变），宿主端口仍为 `18081`，镜像使用官方多架构 `node:20-alpine`（无需私有镜像仓库），网关源码在打包时从 `linux/` 同步进包。Compose 通过 `external: true` 复用飞牛系统默认网络 **`trim-default`**，不创建项目专属 Docker bridge、不占用额外网段。**安全默认（1.0.3 审核整改）**：模板不再包含任何默认/公开示例设备令牌，默认 `allowed_targets=[]` 拒绝所有内网目标；首次启动必须打开网关网页完成首次安全设置（设置独立随机密钥并明确填写允许访问的目标网段/端口），公开示例令牌会被拒绝，设置完成后页面永久锁定。网关端口 `18081` 需通过 FN Connect 快捷访问/防火墙开放或映射，页面会明确提示风险，切勿直接暴露到公网。

1. 构建 `.fpk`（需要 Node.js ≥ 20 与官方 [`fnpack`](https://developer.fnnas.com/docs/cli/fnpack/) 1.3.4+）：

   ```powershell
   cd fnos
   $env:FNPACK_BIN = 'C:\tools\fnpack.exe'   # fnpack 可执行文件路径，或加入 PATH
   node scripts/build-fpk.mjs              # 产出 fnos/dist/fn-tunnel-gateway-1.0.3.fpk（默认未签名调试包）
   ```

   bash 下为 `FNPACK_BIN=/path/to/fnpack node scripts/build-fpk.mjs`。需要签名包时，按[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)配置证书并 `fnpack cert import` 后运行 `node scripts/build-fpk.mjs --sign`。也可直接从 [GitHub Releases v1.2.3](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.3) 下载已签名的成品 `FNConnectTunnel-fnOS-1.0.3.fpk`，跳过构建。
2. 安装到飞牛（两种方式任选）：
   - **应用中心**：打开应用中心 → 手动安装 → 选择 `FNConnectTunnel-fnOS-1.0.3.fpk`（Release 资产已使用开发者证书签名；自行构建的未签名调试包会出现「未经验证应用安全提示」，确认包来源可信后继续）。
   - **SSH + appcenter-cli**：`appcenter-cli install-fpk /tmp/FNConnectTunnel-fnOS-1.0.3.fpk`（需要 root 或具备应用中心 RPC 权限的账号，必要时加 `sudo`），随后 `appcenter-cli start fn-tunnel-gateway`。本地安装 `.fpk` 时 CLI 可能输出 `Accepting package signature risk for local application` 提示后继续，确认来源可信即可。
3. **首次安全设置（必须）**：安装后应用会自动启动，但此时 `readyz` 返回 `503 {"status":"setup_required"}`，`/` 显示「首次安全设置」页。请立即在浏览器打开 `http://<NAS IP>:18081/`（或飞牛桌面应用入口），设置独立访问密钥（至少 16 位，留空自动生成随机密钥；不要使用公开示例令牌），并按需填写允许访问的目标网段与 TCP/UDP 端口（留空表示**不允许任何内网目标**；不要填 `0.0.0.0/0` 或 `::/0`）。设置成功后密钥只显示一次，页面立即锁定，不再允许在网页上查看/修改密钥或策略；后续确需调整请通过 SSH 编辑 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json` 并重启应用。请按页面提示在 FN Connect「快捷访问」/防火墙开放或映射 `18081` 端口，不要直接暴露到公网；首次设置完成前请勿开放端口。
   - 配置自动生成在应用数据共享目录 `fn-tunnel-gateway/config/config.json`（实测 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，也可经稳定软链 `/var/apps/fn-tunnel-gateway/shares/config/config.json` 访问）；首次设置完成后文件权限为 600。**升级/换版本会沿用原配置，不会重新生成**：配置文件不在应用包或容器内，`install_callback`/入口脚本只在文件不存在时生成模板，存在时永不覆盖；真机多版本切换实测配置哈希/mtime/inode 不变。
4. 验证：`curl http://<NAS IP>:18081/healthz` 应返回 `{"status":"ok"}`；完成首次设置后 `curl http://<NAS IP>:18081/readyz` 返回 `{"status":"ready"}`（设置前为 503 `setup_required`）；`docker ps --filter name=fn-tunnel-gateway` 应可见运行中的 `Up (healthy)` 容器；网关日志用 `docker logs fn-tunnel-gateway` 查看。
5. FN Connect 与客户端接入：在飞牛 Docker 中通过 `fn-tunnel-gateway` 容器的「快捷访问」18081 入口获取网关地址，客户端登录后会自动识别并回填；把首次设置页显示/设置的访问密钥填入 Windows / Android 客户端的「设备令牌」。

> **安装前注意**：若此前已按 `linux/` 部署过原网关，请先在飞牛 Docker 中停止并删除 `fn-tunnel-gateway` 容器（或执行 `docker compose down`）以释放 `18081` 端口和容器名。完整的安装、配置、升级、卸载与排障步骤见 **[`docs/FNOS_APP_INSTALL.md`](docs/FNOS_APP_INSTALL.md)**；构建与实测范围见 [`fnos/README.md`](fnos/README.md)。

> **真机实测结果（1.0.3 安全整改）**：在真实飞牛 fnOS 1.2.1202（x86_64）上全新安装签名包 **1.0.3**：应用 `running`、容器 `Up (healthy)`、网络仅接入 `trim-default`；示例配置 `devices=[] / allowed_targets=[]`，`readyz=503 setup_required`，`/` 显示首次安全设置页并明确提示开放/映射 18081 端口与勿公网暴露。实测首次设置 API 拒绝公开示例令牌、`0.0.0.0/0`/`::/0`、无端口目标等非法输入且不修改配置；提交有效独立密钥与显式目标后写入配置（权限 600、`allow_unsafe=false`）、页面立即锁定、再次提交返回 409；WebSocket 新密钥收到 `STATE READY`，公开示例令牌返回 `HTTP 403`。测试后已恢复原有真实配置，1.0.3 正常运行、`readyz` 为 `ready`，真实密钥接入正常。此前网络修复（`trim-default`，无自定义 bridge）、`/app/config` 挂载点修复、升级配置保留（1.0.1↔1.0.2 切换配置哈希/mtime/inode 不变）、签名（RSA-SHA256）与应用说明（免费隧道、速率取决于 FN Connect、Windows/Android 下载页）均已保留；`appcenter-cli install-fpk` 对已安装应用会跳过、不执行覆盖升级，CLI 下换版本需卸载再安装（配置共享目录保留），应用中心界面升级由 fnOS 管理。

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

普通用户可直接在 GitHub Releases 的 `v1.1.0` 资产中下载已签名 APK 安装；首次启动按提示授予 VPN 权限，并填写自己网关的登录页、入口和设备令牌。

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
# Linux 网关
cd linux; npm install; npm test

# Windows 客户端（含针对真实 Linux 网关的端到端测试）
cd windows; npm install; npm test

# Android 客户端（e2e 需要 PATH 中有 node 且 linux/node_modules/ws 存在）
cd android; flutter analyze; flutter test -j 1 -r expanded

# 飞牛应用（.fpk）：打包规范、脚本、网关运行与产物解包验证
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

## 安全注意事项

- `linux/config/config.json`、`windows/config.json`、飞牛应用 `config.json`、Android `key.properties`、keystore、登录 Cookie 和真实设备令牌都是本地私有文件，不要提交到仓库或粘贴到公开文档；仓库只提供 `config.example.json` 模板。**网关不再提供任何默认或公开示例设备令牌，旧公开示例令牌 `fn-tunnel-demo-token` 会被网关拒绝**；首次部署必须通过网关网页的「首次安全设置」生成/设置独立随机访问密钥（至少 16 位），并只填写需要放行的内网目标网段与端口（默认不放行任何目标）。若生产网关过去使用过公开示例令牌/共享令牌，应视为已泄露并重新部署、更换独立密钥。
- 飞牛应用的配置位于应用数据共享目录 `fn-tunnel-gateway/config/config.json`（实测 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，也可经 `/var/apps/fn-tunnel-gateway/shares/config/config.json` 访问；首次安装/启动从无密钥、无 ACL 的公开模板生成，经首次设置后权限为 600），同样包含设备密钥与访问白名单，请勿公开或提交；打包产物只包含公开模板，不包含私有配置。首次安装后请立即完成网页首次设置并确认 `readyz` 变为 `ready`；网页设置完成后即锁定，不再提供修改入口。
- 网关端口 `18081` 仅应通过 FN Connect「快捷访问」/受控反向代理或防火墙访问，**不要把 `18081` 明文直接暴露到公网**；首次设置完成前请勿开放端口。首次设置页与文档均给出了明确风险提示。
- Windows 安装包中的登录助手使用 Windows DPAPI（当前用户）保存令牌与登录 Cookie；令牌不会写入日志或回显到页面。
- Android 端将登录 Cookie 保存在应用私有的 `shared_preferences` 中，并在隧道握手中发送；设备令牌同样不写入日志。
- 客户端对外连接必须使用 `wss://`（`ws://` 仅用于受信任的局域网调试）；网关的 TLS 由 FN Connect 入口终止。
- 虚拟网卡只应写入需要走隧道的内网网段，避免把客户端自身到网关的连接卷入隧道。
