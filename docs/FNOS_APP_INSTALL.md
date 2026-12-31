# 飞牛应用安装教程（FN Tunnel 网关 `.fpk`）

本教程说明如何把仓库新增的飞牛 fnOS 应用 [`fnos/`](../fnos) 安装到飞牛 fnOS，
并在应用中心完成启动、配置、FN Connect 接入与排障。

> **这是新增的飞牛应用安装方式，原有 `linux/` 网关完整保留。**
> `linux/`（Docker Compose 部署，见 [`DEPLOYMENT.md`](DEPLOYMENT.md)）与 `fnos/`（飞牛应用）
> 交付的是同一个 `fn-tunnel-gateway` 网关，**二选一部署，不要同时运行**。
> 应用严格遵循飞牛应用开放平台的包结构与生命周期规范：
> <https://developer.fnnas.com/docs/guide/>。

## 1. 应用是什么

`fnos/` 把 `linux/` 网关打包成可在飞牛「应用中心」安装的 `.fpk`：

| 项目 | 值 |
| --- | --- |
| 应用名（`appname`） | `fn-tunnel-gateway` |
| 应用中心显示名称 | FN Tunnel 网关 |
| 应用版本 | `1.0.3` |
| 容器名 | `fn-tunnel-gateway`（与 `linux/compose.yaml` 一致） |
| 容器镜像 | 官方多架构镜像 `node:20-alpine`（无需自建/私有镜像仓库） |
| 宿主访问端口 | `18081` |
| 支持架构 | `all`（x86_64 与 arm64，取决于 `node:20-alpine` 多架构镜像） |
| 运行用户 | `run-as=package` 专用应用用户；容器以 `${TRIM_UID}:${TRIM_GID}` 运行 |
| 容器网络 | 仅复用飞牛系统默认网络 **`trim-default`**（`external: true`）；不新建自定义 Docker bridge、不占用额外网段 |
| 应用说明（`desc`） | 免费隧道；速率取决于 FN Connect 的速率；首次安装需网页设置独立密钥与允许目标、提示开放 18081 端口且勿公网暴露；附 Windows 客户端与 Android App 的 Release 下载页地址 |
| 首次安全设置 | 首次启动时无设备密钥、无允许目标（`allowed_targets=[]`），`/` 为首次安全设置页、`/readyz` 返回 503 `setup_required`；在网页设置独立密钥（≥16 位）与明确的目标网段/端口后立即生效并锁定，之后网页不再提供设置入口 |
| 端口提示 | 网关入口端口 `18081` 需在 FN Connect「快捷访问」/防火墙开放或映射；首次设置页明确提示风险，请勿将 `18081` 直接暴露到公网 |
| 配置位置 | 应用共享目录 `fn-tunnel-gateway/config/config.json` |
| 桌面入口 | 仅管理员可见，打开 `http://<NAS>:18081/` 网关首页 |

应用行为与原网关一致：

- 网关源码在**构建 `.fpk` 时**从 `linux/` 同步进包，`linux/` 源文件不做任何修改；
- 容器名保持 `fn-tunnel-gateway`，Windows / Android 客户端登录后仍会自动打开飞牛 Docker，
  识别该容器并读取「快捷访问」18081 入口（`wss://<容器ID>-0.<FN ID>.5ddd.com`）；
- Compose 以 `external: true` 复用系统默认网络 `trim-default`，不创建项目专属 bridge、不占用额外网段（满足应用商店审核要求）；
- **安全默认（1.0.3 审核整改）**：没有默认/公开示例设备令牌（旧公开示例令牌会被网关拒绝），默认不允许访问任何内网目标；必须先在网关网页完成首次安全设置（独立随机密钥 + 显式允许访问的目标/端口），设置后网页锁定；
- 应用说明写明「免费隧道」「隧道速率取决于 FN Connect 的速率」，并给出 Windows 客户端与 Android App 的 Release 下载页链接（当前指向 v1.1.0 Release，内含 `FNConnectTunnel-Setup-1.1.0.exe` 与 `FNConnectTunnel-Android-1.1.0.apk`）；
- 设备令牌鉴权、内网 ACL、流复用、UDP 转发等协议与 `linux/` 完全相同。

应用包结构、构建脚本与测试见 [`fnos/README.md`](../fnos/README.md)。

## 2. 前置条件

对照官方[准备工作](https://developer.fnnas.com/docs/quick-started/prerequisites/)：

- [ ] 一台已初始化、可通过浏览器访问的飞牛 fnOS 设备（x86_64 或 arm64）；
- [ ] 管理员账号可登录，至少一个可用存储空间（应用会安装到所选存储空间）；
- [ ] 飞牛应用中心与飞牛 Docker 可正常使用，NAS 能拉取 Docker Hub 的
      `node:20-alpine` 镜像（网络受限时先在飞牛 Docker 设置镜像加速/代理，见[排障](#8-排障)）；
- [ ] NAS 的 **18081** 端口未被占用；若之前用 `linux/` 部署过原网关，请先在飞牛 Docker 中
      停止并删除 `fn-tunnel-gateway` 容器（或 `docker compose down`），否则会端口/容器名冲突；
- [ ] 构建 `.fpk` 的开发电脑有 Node.js ≥ 20 与官方 `fnpack` 1.3.4+（若直接从 [Releases v1.2.3](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.3) 下载 `FNConnectTunnel-fnOS-1.0.3.fpk` 可跳过）；
- [ ] 本地安装第三方 `.fpk` 时，飞牛可能提示来源/安全确认；Release 资产已使用开发者证书签名，
      自行用 `--nosign` 构建的调试包缺少签名，确认包来源可信后再继续。正式分发/上架必须使用开发者证书签名并提交审核。

## 3. 构建 `.fpk`

> **免构建直接安装**：从 [GitHub Releases v1.2.3](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.3)
> 下载 `FNConnectTunnel-fnOS-1.0.3.fpk`（已使用开发者证书签名的安装包，RSA-SHA256；SHA-256 见 Release 说明），
> 然后直接从第 4 节开始安装。需要自行修改或正式签名时再按下文构建。

`.fpk` 是扩展名为 `.fpk` 的 tar 包，由官方 `fnpack` 校验并生成。
下载与用法见官方 [fnpack 文档](https://developer.fnnas.com/docs/cli/fnpack/)。

```powershell
# PowerShell（Windows；fnpack 下载 Windows x86 版本后放到任意目录）
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'
node scripts/build-fpk.mjs
```

```bash
# bash（Linux / macOS）
cd fnos
FNPACK_BIN=/path/to/fnpack node scripts/build-fpk.mjs
```

脚本会依次：

1. 把 `linux/` 运行时（`src/`、`web/`、`package.json`、`package-lock.json`、公开配置模板）
   与 `ws` 依赖同步到 `fnos/app/gateway/`（生成目录，已 gitignore）；
2. 调用 `fnpack build --nosign` 校验并打包；
3. 把产物移动到 `fnos/dist/fn-tunnel-gateway-1.0.3.fpk`。

已有 fnOS 开发者证书并已执行 `fnpack cert import` 时，可用
`node scripts/build-fpk.mjs --sign` 生成签名包（Release 成品即由此方式构建，包内含
`META-INF/signature.json`、`checksums.json`、`developer.crt`）；证书申请与导入见官方
[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)。

> `--nosign` 仅用于本地调试，不能提交应用商店上架；签名后仍需提交应用审核/上架，流程见官方
> [上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)。

构建后建议先跑一遍项目内验证（详见 [`fnos/README.md`](../fnos/README.md)）：

```powershell
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'
npm test
```

## 4. 安装到飞牛

### 方式 A：应用中心手动安装（推荐）

对应官方[测试应用 · 通过应用中心安装](https://developer.fnnas.com/docs/quick-started/test-application/)：

1. 把 `fnos/dist/fn-tunnel-gateway-1.0.3.fpk` 放到本机可上传的位置（或先复制到 NAS 的某个共享文件夹）。
2. 浏览器打开飞牛 fnOS，进入 **应用中心 → 手动安装**。
3. 选择 `fn-tunnel-gateway-1.0.3.fpk`，等待解析。
4. 若出现「未经验证应用安全提示」，核对包来源为可信的自建包后按界面提示继续；
   如提示「安装文件校验失败」或「无法校验安装文件」，参见下方排障。
5. 安装完成后，在应用中心「我的应用」或桌面图标中找到 **FN Tunnel 网关**。
6. 安装后通常会自动启动（fnOS 1.2.1202 实测安装后状态即为 `running`）；若未自动启动，点击 **启动**，状态应显示为运行中。
7. **立即完成首次安全设置**：打开应用入口或 `http://<NAS IP>:18081/`，按第 5 节设置独立密钥与允许访问的目标范围；设置前服务状态为 `setup_required`（待首次设置），隧道不可用；设置完成后页面锁定。

### 方式 B：SSH + `appcenter-cli`

对应官方 [appcenter-cli](https://developer.fnnas.com/docs/cli/appcentercli/)，
适合脚本化安装与重复测试。把下面命令中的 `<NAS_USER>`、`<NAS_IP>` 替换为你的值：

```bash
# 在本机把 .fpk 传到 NAS（可用你习惯的 SCP/SFTP/文件管理方式）
scp fnos/dist/fn-tunnel-gateway-1.0.3.fpk <NAS_USER>@<NAS_IP>:/tmp/

# SSH 登录 NAS 后执行（需要 root 或具备应用中心 RPC 权限的账号；必要时加 sudo）
appcenter-cli install-fpk /tmp/fn-tunnel-gateway-1.0.3.fpk
appcenter-cli list
appcenter-cli start fn-tunnel-gateway
```

> **实机注意（fnOS 1.2.1202 实测）：**
> - `appcenter-cli` 需要访问应用中心 RPC（`/run/trim_app_cgi/rpcbroker`，仅 `root` 或 `OfficialAppUsers` 组可读写）。
>   普通管理员 SSH 用户直接运行可能报 `ApplyPermission ... dial unix /run/trim_app_cgi/rpcbroker: connect: permission denied`，
>   请改用 `sudo appcenter-cli ...` 或以 root 执行（本仓库真机测试即以 root 级权限调用应用中心后端）。
> - 本地安装 `.fpk`（包括签名包）时，CLI 可能输出
>   `[Info]Accepting package signature risk for local application [fn-tunnel-gateway].` 提示后继续
>   （旧版本本地安装时实测出现过；以实际输出为准）；这是本机来源确认提示，确认来源可信后继续；
>   未签名 `--nosign` 调试包不可用于正式上架。
> - `install-fpk` 传入的 `.fpk` 路径必须对**宿主机应用中心服务**可见；直接在本机 SSH 上使用 `/tmp/...` 或共享文件夹路径即可。
> - 安装成功后 `appcenter-cli list` 显示 `FN Tunnel 网关 1.0.3`，`status fn-tunnel-gateway` 返回 `running`；首次启动处于待首次设置状态，`/readyz` 返回 503 `setup_required`，完成第 5 节设置后为 `ready`。

如应用安装不成功，先确认 `fnpack` 版本与包完整性，再查看 `appcenter-cli` 输出；
也可在应用中心查看安装错误提示。

> 若你直接在 NAS 上开发调试，也可将整个仓库放到 NAS 后，在 `fnos/` 执行
> `node scripts/sync-gateway.mjs && node scripts/build-fpk.mjs` 生成 `.fpk`，
> 再用 `appcenter-cli install-local`（从本地目录安装，见官方文档）。
> 注意：**必须先同步网关运行时**，直接对未同步的 `fnos/` 打包会缺少 `app/gateway`。

### 安装后目录说明

| 内容 | 位置（通常） |
| --- | --- |
| 应用文件（含只读挂载到容器 `/app` 的网关运行时） | `/var/apps/fn-tunnel-gateway/target/` → `<存储卷>/@appcenter/fn-tunnel-gateway/`（`${TRIM_APPDEST}`） |
| 可编辑配置共享目录 | `<存储卷>/@appshare/fn-tunnel-gateway/config/`（`TRIM_DATA_SHARE_PATHS` 即该目录；卷号因安装存储卷而异） |
| 配置目录软链 | `/var/apps/fn-tunnel-gateway/shares/config` → `<存储卷>/@appshare/fn-tunnel-gateway/config` |
| 网关运行日志 | `docker logs fn-tunnel-gateway`；生命周期/启动输出另见 `/var/log/apps/fn-tunnel-gateway.log` |
| 容器名 | `fn-tunnel-gateway` |
| 容器网络 | 仅接入系统默认网络 **`trim-default`**（`external: true`）；不创建项目专属 bridge、不新增网段 |
| 应用中心管理的 Compose 项目 | `config/resource` → `docker-project`（`app/docker/docker-compose.yaml`） |

> 路径以 fnOS 实际行为为准；找不到配置时用下一节的 `docker inspect` 命令直接查挂载来源。

## 5. 首次启动与首次安全设置

### 5.1 首次启动自动生成空白安全模板

应用安装时 `cmd/install_callback` 会尽力把公开模板写入配置共享目录；若此时共享目录尚未就绪，
容器入口脚本会在**首次启动**时自动生成 `config.json`：

- 模板来自 `linux/config/config.example.json`，**不含任何默认或公开示例设备令牌**（`authorization.devices=[]`）；
- 模板的 `policy.allowed_targets=[]`，**默认拒绝所有内网目标**，`allow_unsafe_targets=false`；
- 因此首次启动后网关处于**待首次设置状态**：`/healthz` 返回 `{"status":"ok"}`、`/readyz` 返回 `503 {"status":"setup_required"}`，`/` 显示「首次安全设置」页面；此时所有隧道 WebSocket 连接均被拒绝（没有可用令牌）；
- 已存在且有效的 `config.json` 永远不会被覆盖；从旧版本升级且已有合法私有令牌的用户不会重新进入首次设置。

> **重要：**没有任何可用的默认密钥，也不能用公开示例令牌（旧的公开示例令牌会被网关拒绝，设备密钥至少 16 位）。首次启动后请立即完成下面设置，设置完成前不要开放 `18081` 端口或暴露到公网。

### 5.2 在网关网页完成首次安全设置（设置后锁定）

1. 浏览器打开 `http://<NAS_IP>:18081/`（或在飞牛桌面打开「FN Tunnel 网关」应用入口，iframe 地址相同）。首次启动时会显示 **「FN Tunnel 网关 · 首次安全设置」** 页面，并给出安全提示与端口提示。
2. 填写 **设备密钥**：至少 16 位，仅自己掌握的独立随机密钥。可点「随机生成」或留空由服务端自动生成 32 字节随机密钥；不能使用公开示例/默认令牌。
3. 按需填写 **允许访问的目标网段**（IP 或 CIDR，例如 `192.168.1.0/24`，每行或逗号分隔）与 **允许的 TCP / UDP 端口**（逗号分隔或 `all`；留空表示该协议不允许）。**默认留空 = 不允许访问任何内网目标**；请只填写确实需要访问的目标与端口；不要填写 `0.0.0.0/0` 或 `::/0`。目标默认也不允许回环/链路本地/云元数据等不安全地址（`allow_unsafe_targets=false`）。
4. 点击 **「完成首次设置并锁定」**。成功后：
   - 页面**只显示一次**设备密钥（请立即复制并保存到安全位置）；
   - 设置立即生效（无需重启容器）：`/readyz` 变为 `{"status":"ready"}`，网页刷新后显示「已锁定」状态页，**不再显示密钥/策略设置入口**，再次 `POST /api/setup` 返回 `409 already_setup`；
   - `config.json` 写入 `authorization.devices=[{device_id:"dev-main", token:"…"}]`、`policy.allowed_targets`（仅你填写的目标/端口）、`setup.completed=true`，文件权限改为 `600`；
   - 页面提示：请在飞牛 FN Connect「快捷访问」/防火墙中确认已开放或映射 **18081** 端口；**不要将 18081 直接暴露到公网**，首次设置完成前不要开放端口。
5. 把该密钥填入 Windows / Android 客户端的「设备令牌」。如遗失密钥：管理员可通过 SSH 以 root 查看/修改 `config.json`，或备份后删除 `config.json` 并重启应用以重新进入首次设置（会丢失此前配置，需先备份）。

> 页面安全说明：首次设置页是首次启动时的临时入口，无登录保护；请在安装后立即完成设置，并确保设置完成前仅可信管理员可访问 `18081`。网关默认在容器内监听 `0.0.0.0:18081` 以配合 Docker 端口映射；请仅通过 FN Connect 受控入口/防火墙访问宿主端口，不要直接暴露到公网。独立 `linux/` 部署可通过把 `config.json` 的 `listen` 改为 `127.0.0.1:18081` 配合本机反向代理来限制监听地址。

### 5.3 配置路径、后续编辑与升级保留

- 配置位于应用共享目录：`<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`（也可经稳定软链 `/var/apps/fn-tunnel-gateway/shares/config/config.json` 访问）。找不到时用：

  ```bash
  docker inspect fn-tunnel-gateway --format '{{range .Mounts}}{{.Source}} -> {{.Destination}}{{"\n"}}{{end}}'
  ```

  `-> /app/config` 对应的源路径即配置目录（首次设置后文件权限 600、属主为应用包用户，需以 root/SSH 编辑）。
- **后续如需调整**（例如为多台设备分别增加独立令牌、收紧目标范围）：网页设置已锁定，请以 root 编辑 `config.json` 后重启应用（`appcenter-cli stop fn-tunnel-gateway && appcenter-cli start fn-tunnel-gateway`，或应用中心停止/启动）。网关只在启动时读取配置，直接改文件不会热重载。
- 手动编辑要点：`authorization.required=true`；每个设备 `device_id` 不同、`token` 独立随机（至少 16 位，禁公开示例值）；`policy.allowed_targets` 只放通必要目标与端口（`tcp_ports`/`udp_ports` 省略或留空 = 不允许）；`allow_unsafe_targets` 保持 `false`。生成随机令牌：

  ```bash
  node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
  ```

- 首次设置写入的 `config.json` 含密钥，不要提交到 Git、截图或粘贴到公开文档；请先备份。
- **升级/换版本不会重新生成配置**：配置文件不在应用包/容器镜像内，`install_callback` 与入口脚本只在文件不存在时生成模板；`upgrade_init`/`upgrade_callback` 不修改配置。真机实测 1.0.1↔1.0.2 切换（卸载/安装替换全部应用文件与容器）时配置哈希/mtime/inode 不变；1.0.3 升级保留原真实配置并可直接跳过首次设置。

### 5.4 验证网关

在 NAS 或同一局域网机器上执行（把 `<NAS_IP>` 换成 NAS 局域网 IP）：

```bash
curl http://<NAS_IP>:18081/healthz    # 期望 {"status":"ok"}
curl http://<NAS_IP>:18081/readyz     # 首次设置前 503 {"status":"setup_required"}；设置后 {"status":"ready"}
docker ps --filter name=fn-tunnel-gateway      # 容器应为 Up / healthy
docker logs --tail 50 fn-tunnel-gateway        # 查看网关启动日志
tail -n 50 /var/log/apps/fn-tunnel-gateway.log   # 应用启动/生命周期输出
```

- 首次设置前 `/` 显示「首次安全设置」页；完成后显示已锁定状态页（不含任何密钥/策略输入框）；
- 页面顶部明确提示网关端口 `18081` 需在 FN Connect/防火墙开放或映射，勿直接暴露公网；首次设置完成前请勿开放端口；
- 服务器日志记录 `setup.completed`（仅目标数量与是否自动生成，不记录密钥）；不记录任何密钥/token；
- 日志中若出现配置 JSON 解析错误或公开示例令牌错误，入口脚本会明确提示并拒绝启动/加载，修正后重启即可。

## 6. FN Connect 与客户端接入

1. 保持容器名为 `fn-tunnel-gateway`，**不要** `docker rename`，也**不要**修改
   `fnos/app/docker/docker-compose.yaml` 的 `container_name`。
   客户端登录后依赖该固定名称在飞牛 Docker 中自动识别网关容器。
2. 在飞牛 Docker 中确认 `fn-tunnel-gateway` 运行正常、宿主端口 `18081` 已映射；
   通过该容器的「快捷访问」中的 `18081` 入口获取 FN Connect 地址，形如：

   ```text
   https://<容器ID>-0.<FN ID>.5ddd.com
   ```

3. 在飞牛 FN Connect 中为该入口配置映射，目标为 NAS 的 `18081` 端口；
   TLS 由 FN Connect 入口终止，**不要把 18081 明文暴露到公网**。
4. Windows / Android 客户端按仓库根 [`README.md`](../README.md) 新手教程操作：
   - 登录页地址：`https://5ddd.com/<FN ID>`；
   - 设备令牌：填写首次安全设置页显示/设置的独立密钥（或后续在 `config.json` 中为该设备登记的 `authorization.devices[].token`）；旧的公开示例令牌已被网关拒绝；
   - 客户端登录成功后会自动打开飞牛 Docker，识别 `fn-tunnel-gateway` 容器，
     读取「快捷访问」18081 地址并自动回填为 `wss://<容器ID>-0.<FN ID>.5ddd.com`；
   - 如自动识别失败，可在客户端「网关连接」手工填写该 `wss://` 地址，路径保持 `/wisp/`；
   - 隧道入口获取到的 `https://` 会自动转换为 `wss://`，登录页地址保持不变。
5. 若重新创建了容器（例如重装应用），容器 ID 会变化，入口域名随之变化：
   重新在客户端打开飞牛登录页完成登录即可自动更新；手工填写的地址需同步更新。
6. 客户端提示「已经在内网，不能启动隧道服务」是设计行为（客户端有内网保护），
   请用外网 FN Connect 入口或不同网段环境验证。

客户端侧的完整配置、路由网段与虚拟网卡步骤见仓库根 [`README.md`](../README.md) 与
[`windows/README.md`](../windows/README.md)、[`android/README.md`](../android/README.md)。

## 7. 升级、备份、卸载与切换部署方式

### 升级

**配置会沿用、不会重新生成，也不会丢失：**

- 用户配置位于应用数据共享目录（`data-share`：`<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，或经 `/var/apps/fn-tunnel-gateway/shares/config/config.json` 访问），**不在版本化的应用文件或容器镜像里**。升级/换版本替换的是应用文件与容器，应用数据共享目录会保留。
- 生命周期保护：`cmd/upgrade_init`、`cmd/upgrade_callback` 不修改配置；`cmd/install_callback` 与容器入口脚本**仅当 `config.json` 不存在时**才从公开模板生成；文件已存在时永不覆盖。
- 真机实测（fnOS 1.2.1202）：在 1.0.0 → 1.0.1 → 1.0.2 多次版本切换过程中（卸载再安装会替换全部应用文件与容器，比普通升级更彻底），`config.json` 的 **SHA-256、大小、mtime、inode 完全一致**；1.0.1 与 1.0.2 来回切换后重新启动网关，仍使用同一配置且 WebSocket 鉴权正常（有效令牌 `STATE READY`）。
- `appcenter-cli install-fpk` 实测对已安装应用直接提示 `Application [fn-tunnel-gateway] is installed.` 并跳过（即使新包版本更高），它不执行覆盖升级；CLI 下切换版本需先卸载再安装（配置共享目录保留，上一条即此场景实测），应用中心界面/商店的升级流程由 fnOS 管理。
- 自动化测试已覆盖：入口脚本复用已有 `config.json` 而不生成模板；`upgrade_init`/`upgrade_callback`/`install_callback` 不改写已有配置；`install_callback` 首次生成后不覆盖用户修改。
- 仍建议升级前备份 `config.json`：若手动删除了应用共享目录/数据，任何应用都无法恢复该文件，只能重新生成模板或从备份复制。

1. 修改 `fnos/manifest` 的 `version`（以及需要时 `changelog`），如有网关代码更新则同步在 `linux/` 中进行；
2. 重新执行 `node scripts/build-fpk.mjs`（未签名调试）；正式发布需先 `fnpack cert import` 导入开发者证书，再执行 `node scripts/build-fpk.mjs --sign`；
3. 在应用中心用新版本 `.fpk` 执行升级；若使用 `appcenter-cli` 且提示 `Application [...] is installed.`，则先卸载旧版本再安装新包（配置共享目录保留），或按应用中心界面提示操作；
4. 升级后确认应用列表版本、容器 `Up (healthy)`、`/healthz` 正常，并核对 `config.json` 的哈希与升级前一致。

> 修改 `linux/` 网关代码后仍需同时跑通 `linux/` 原有测试（`cd linux; npm test`）；
> 本应用会在下次构建 `.fpk` 时把最新 `linux/` 源码同步进包。

### 备份

备份配置共享目录中的 `config.json`（以及其中的设备令牌）。该文件是网关鉴权与 ACL 的唯一来源。

### 卸载

在应用中心卸载 **FN Tunnel 网关**（或使用 `appcenter-cli` 的应用管理功能）。
本应用的 `cmd/uninstall_init` / `cmd/uninstall_callback` 不删除配置共享目录，
但最终数据保留行为以 fnOS 卸载流程为准——**卸载前请先备份 `config.json`**。
卸载后 fnOS 会清理其托管的 Compose 项目/容器与应用文件（实测清理了 `/var/apps/fn-tunnel-gateway` 与
`<存储卷>/@appcenter/fn-tunnel-gateway`）；**fnOS 1.2.1202 实测卸载后应用共享配置目录仍然保留**，
但不同版本/场景下仍请先备份。

### 从 `linux/` 切换到飞牛应用（或反向切换）

- 原网关 → 飞牛应用（真机实测流程）：
  1. 备份原 `linux/config/config.json`（含设备令牌）；
  2. 在原 `linux/` 部署目录执行 `docker compose down`（或停止并删除 `fn-tunnel-gateway` 容器），释放 `18081` 端口与容器名；
  3. 按本教程安装 `.fpk` 并等待应用启动；
  4. `appcenter-cli stop fn-tunnel-gateway`，把备份的 `config.json` 复制到应用共享目录
     （`<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，或经 `/var/apps/fn-tunnel-gateway/shares/config/config.json`；
     保持应用包用户可读，例如 644），再
     `appcenter-cli start fn-tunnel-gateway`；
  5. 验证配置哈希/内容、`/healthz`、`/readyz` 以及容器 `Up (healthy)`。
- 飞牛应用 → 原网关：在应用中心停止并卸载应用，确认 `fn-tunnel-gateway` 容器已移除，然后按
  [`DEPLOYMENT.md`](DEPLOYMENT.md) 用 `linux/` 重新构建启动。

## 8. 排障

| 现象 | 可能原因 | 处理 |
| --- | --- | --- |
| 安装时提示「未经验证应用安全提示」 | 本地 `--nosign` 包缺少可信签名 | 核实包来自本项目后按界面提示继续；正式分发需用开发者证书签名 |
| 安装时提示「安装文件校验失败」/「无法校验安装文件」 | 签名证书无效/已注销/归属不符，或设备联网校验失败 | 本地调试确认使用自建包并按提示处理；正式包按[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)重新签名；恢复网络后重试 |
| 应用启动失败，提示端口被占用 | `18081` 已被原 `fn-tunnel-gateway` 容器或其他进程占用（`checkport=true` 会拦截） | `docker ps` 检查旧容器并停止/删除；`ss -ltnp \| grep 18081` 查占用进程；确认只保留一种部署 |
| 首次启动后 `readyz` 返回 `503 setup_required`，隧道连不上，`/` 显示首次安全设置页 | 正常：没有默认密钥且默认不允许任何目标，必须先完成首次安全设置 | 打开 `http://<NAS_IP>:18081/` 设置独立密钥与允许访问的目标/端口；设置后 `readyz` 变为 `ready`、页面锁定；设置完成前不要开放端口 |
| 首次设置时提示「不能使用公开示例令牌」/「至少 16 位」 | 使用了已停用的公开示例值、过短或带空白的密钥 | 使用「随机生成」或自行设置 ≥16 位独立随机密钥；旧公开示例令牌已被网关拒绝 |
| 首次设置已锁定，想修改密钥或增加设备/目标 | 设计如此：网页首次设置成功后永久锁定，不再提供密钥/策略修改入口 | 通过 SSH 以 root 编辑 `config.json`（首次设置后权限 600）并重启应用；修改前先备份；也可以删除 `config.json` 后重启重新进入首次设置（会丢失原配置，先备份） |
| 日志提示 `must not use the public demo token` / `token must be at least 16 chars` | 手动编辑 `config.json` 时使用了公开示例令牌或过短令牌 | 每个设备改为独立随机令牌（≥16 位），旧公开示例令牌不可用；改完重启应用 |
| 启动报 `read-only file system` / `make mountpoint "/app/config"` | 应用包缺少 `gateway/config` 空目录挂载点（只读 `/app` 下 Docker 无法自建） | 本项目 1.0.0 起已修复并加入测试断言（1.0.1/1.0.2/1.0.3 保留）；请用最新构建的 `.fpk` 重新安装；确认 `app/gateway/config/` 为空目录且随包 |
| 启动报 `network trim-default not found` / `external network ... not found` | 系统默认网络 `trim-default` 缺失或被改名（正常 fnOS Docker 环境应自带） | 用 `docker network ls` 确认存在 `trim-default`；不要把 Compose 改成自定义网络；必要时重启飞牛 Docker/修复系统网络后重试 |
| 应用创建了项目专属 bridge / 被审核指出额外占用网段 | 旧版（1.0.0）Compose 未指定 external 网络时 Compose 自动创建 `<project>_default` bridge | 1.0.1 起已改为 `networks: trim-default: external: true` 且不声明自定义 bridge；请使用 1.0.1+（当前 1.0.3）；用 `docker network ls` 与 `docker inspect fn-tunnel-gateway --format '{{json .NetworkSettings.Networks}}'` 核对只有 `trim-default` |
| 应用一直显示未运行 / 容器反复重启 | 镜像拉取失败、配置 JSON 损坏、共享目录不可读等 | `docker ps -a --filter name=fn-tunnel-gateway`、`docker logs --tail 100 fn-tunnel-gateway`、`docker inspect fn-tunnel-gateway`；日志另见 `/var/log/apps/fn-tunnel-gateway.log` |
| 日志提示 `node:20-alpine` 拉取失败或超时 | NAS 访问 Docker Hub 受限 | 在飞牛 Docker 设置镜像加速/代理后重试启动；确认镜像支持 x86_64/arm64；本应用不依赖自定义私有镜像 |
| 日志提示 `config.json is not valid JSON` | 编辑配置时 JSON 语法有误 | 修正 `config.json`（可用本地 JSON 校验工具）后重启应用；入口脚本会拒绝启动并给出该提示 |
| 日志提示 `config directory /app/config is not mounted` 或 `cannot read .../config.json` | 数据共享目录未创建、挂载变量为空或权限不足 | 用 `docker inspect fn-tunnel-gateway` 查看 `-> /app/config` 的源路径是否存在；检查应用共享配置目录与权限；必要时重装应用 |
| 找不到 `config.json` | 首次启动尚未完成，或路径不在文件管理器默认视图 | 先确认应用已成功启动；用 `docker inspect` 查 `-> /app/config` 的源路径（形如 `<存储卷>/@appshare/fn-tunnel-gateway/config`）；检查应用数据共享目录 |
| 客户端登录后自动获取网关超时/找不到容器 | 容器未运行、容器名被改、Docker 快捷访问缺少 18081 入口 | 确认 `docker ps` 中容器名为 `fn-tunnel-gateway` 且 Up；在飞牛 Docker 打开该容器「快捷访问」确认 `18081` 可用；重启应用后在客户端重新打开飞牛登录页；仍失败则手工填写 `wss://` 入口 |
| 客户端提示 401 / 403 | 设备令牌与首次设置页设置的密钥/`config.json` 不一致；使用了旧公开示例令牌；登录 Cookie 过期；改配置后未重启网关 | 核对客户端令牌与首次设置页保存的密钥（或 `authorization.devices[].token`）；不要使用公开示例令牌；重新完成 FN Connect 登录；重启应用让新配置生效 |
| 无法在文件管理器/普通账号保存 `config.json` | 首次设置后文件权限为 600、属主为应用包用户 | 以 root 通过 SSH 编辑（例如 `sudo` 或 `docker exec`）；修改后保持属主/权限并重启应用；不要 manually 放宽到全局可写 |
| 客户端提示「已经在内网，不能启动隧道服务」 | 客户端内网保护（设计行为） | 使用外网 FN Connect 入口或不同网段环境测试，不要绕过该保护 |
| 应用卡片打开空白或无法访问首页 | 端口入口仅管理员可见、服务未就绪或 iframe 环境限制 | 直接访问 `http://<NAS_IP>:18081/` 与 `/healthz` 验证服务；用管理员账号打开应用；确认 `manifest.service_port` 与 Compose 映射均为 18081 |
| `appcenter-cli` 报 `ApplyPermission ... rpcbroker: connect: permission denied` | 当前 SSH 用户不在 `OfficialAppUsers` 且非 root | 使用 `sudo appcenter-cli ...` 或以 root 执行（见方式 B 的实机注意） |
| `appcenter-cli install-fpk` 报 `Something wrong with appcenter: code 18000` | `.fpk` 路径在宿主机应用中心侧不可见，或包校验/下载阶段失败 | 确认传入的是宿主机实际路径（如 `/tmp/xxx.fpk`）；确认包完整；查看 `/var/log/trim_app_center/` 日志（需 root） |
| `appcenter-cli install-fpk` 失败（其他） | 权限不足、存储空间不足、fnpack 版本过旧或包损坏 | 用 root/有权限账号在 NAS 上执行；确认存储空间可用；使用官方 `fnpack` 1.3.4+ 重新打包后重试 |
| 同步/打包时报找不到 `fnpack` 或 `ws` | 未安装 fnpack / 未设置 `FNPACK_BIN`；npm 仓库不可达且 `linux/node_modules` 不存在 | 按[fnpack 文档](https://developer.fnnas.com/docs/cli/fnpack/)安装并设置 `FNPACK_BIN`；先在 `linux/` 执行一次 `npm install` 后重试 |

## 9. 已验证范围（如实说明）

**已在仓库构建环境实测通过：**

- 官方 `fnpack 1.3.4` 对 `fnos/` 校验并 `build --nosign` 成功（产物约 106 KB）；1.0.3 使用真实开发者证书
  `build --sign` 成功（117,255 字节、SHA-256 见 Release v1.2.3 说明），包内 `META-INF/signature.json`
  为 RSA-SHA256、`checksums.json` 与 `developer.crt` 齐全，内嵌证书与导入证书 SHA-256 一致；
- `cd fnos && npm test`：16/16 通过，包括暂存网关真实启动并返回
  `/healthz`、`/readyz`、`/`，入口脚本配置生成与损坏 JSON 拒绝，`install_callback`
  首次生成且不覆盖配置，以及对最终 `.fpk` 解包检查（无私有配置、无 `.DS_Store`、必需文件齐全）；
  Compose 测试新增断言：服务只加入 external 的 `trim-default`，无 `driver`/`ipam`/`subnet` 自定义网络声明；
  应用说明测试断言：`desc` 必须包含「免费隧道」「速率取决于 FN Connect 的速率」、首次安全设置/默认拒绝目标/端口风险提示、Windows/Android App 的 Release 下载页与两个链接；
  升级持久化测试：入口脚本复用已有用户 `config.json`（不重新生成模板）；`upgrade_init`/`upgrade_callback`/`install_callback` 不改写已有配置；
  安全模板断言：暂存配置 `devices=[]`、`allowed_targets=[]`、`allow_unsafe_targets=false`，暂存网关与示例配置中不含公开示例令牌字面量；真实运行时首次启动 `/` 为首次设置页、`readyz=503 setup_required`，通过 `/api/setup` 提交后立即变为 `ready`、页面锁定；
- `cd linux && npm test`：51/51 通过（原有 47 项 + 4 项首次安全设置测试）；首次设置测试覆盖：首次页面与 `readyz`、拒绝公开示例令牌/短令牌/默认路由/无端口目标/非法目标且不改配置、有效密钥与显式 ACL 写入并实时生效/页面锁定/再次设置 409/WebSocket 新密钥 `STATE READY` 与旧令牌 403、留空自动生成随机密钥且默认拒绝全部目标；
- 打包用例中 `app/gateway/src` 等与 `linux/` 逐字节一致，图标满足 64×64/256×256 且 < 1 MB；
- Windows 客户端测试 194/194 通过、Android 客户端 94/94 通过（`tun.enabled`、`tun.autoStart`、TUN 服务安装路径与默认令牌整改见 `windows/README.md`、`android/README.md`）。

**已在真实飞牛 fnOS 1.2.1202（x86_64）上实测通过：**

- **1.0.3 审核整改真机场景**：卸载旧版并移走真实配置后全新安装签名包 1.0.3：
  应用列表显示 `FN Tunnel 网关 / 1.0.3 / running`，容器 `Up (healthy)`，容器仅接入 `trim-default`（无自定义网络）；
  首次启动配置模板为 `devices=[]`、`allowed_targets=[]`、`allow_unsafe_targets=false`，`healthz=200 {"status":"ok"}`、
  `readyz=503 {"status":"setup_required"}`，`/` 为「首次安全设置」页并包含「默认不允许访问任何内网目标」与
  「开放/映射 18081、勿直接暴露公网」风险提示；`/setup.js` 正常返回；
- 真机首次设置 API 实测：公开示例令牌、`0.0.0.0/0`、`::/0`、填写目标但无端口等均返回 400 且不修改配置；
  提交有效独立密钥与显式目标（如 `192.168.50.0/24` + TCP 端口）返回 200，配置写入
  `authorization.devices=[{device_id:"dev-main", token:...}]`、`policy.allowed_targets` 仅含显式目标、
  `allow_unsafe_targets=false`、`setup.completed=true`，文件权限 `600`；`readyz` 立即变为 `200 ready`、`/` 显示
  「Initial security setup is complete and locked」且无设置表单；再次 `POST /api/setup` 返回 `409 already_setup`
  且密钥不变；WebSocket 使用新密钥收到 `STATE READY`，公开示例令牌/旧密钥返回 `HTTP 403`；
- 测试完成后已恢复真实用户配置（哈希与备份一致、模式 644、属主为应用包用户）：1.0.3 正常运行、`readyz=200 ready`、
  页面为已锁定状态，真实密钥 WebSocket 鉴权 `STATE READY`、测试密钥 403；证明 1.0.3 兼容已有合法私有配置并跳过首次设置；
- 1.0.2/1.0.1/1.0.0 的已验证项继续有效：签名包安装、应用说明（免费隧道/速率/下载页）解析、`trim-default` 网络复用无新增网络、
  配置文件 644 模板首次生成并可迁移、Compose 变量（`TRIM_UID:TRIM_GID`、`TRIM_DATA_SHARE_PATHS`、`/app` 只读、配置目录读写、
  `read_only=true`、`cap_drop=["ALL"]`、`no-new-privileges`、`/tmp` tmpfs）、`stop/start` 生命周期、
  `/healthz`、`/readyz`、`/`、容器内 WebSocket 鉴权、`uninstall` 清理应用文件但保留共享配置，以及 `/app/config` 挂载点修复；
- **升级/换版本配置保留实测**：在 1.0.1 与 1.0.2 之间切换（卸载/安装会替换全部应用文件与容器）时，
  共享配置 `config.json` 的 SHA-256、大小、mtime、inode 均保持不变，字节与原始备份完全一致；
  1.0.2 恢复运行后 WebSocket 鉴权仍为有效令牌 `STATE READY`、无效令牌 `HTTP 403`，证明新版本复用旧配置而非重新生成；
- **网络复用（审核意见修复）**：卸载 1.0.0 后旧的自定义网络随卸载自动清理；安装 1.0.1 前后
  `docker network ls` 数量为 21→20（仅少旧网络、无新增）；后续版本安装后容器仍**仅接入 `trim-default`**
  （系统默认 bridge，172.18.0.0/16 段），无应用创建的自定义网络；打包后 Compose YAML 解析结果为
  `services.gateway.networks=['trim-default']`、顶层 `networks.trim-default={external: true, name: trim-default}`，
  无 `driver`/`ipam`/`subnet` 声明；
- fnOS 成功拉取 `node:20-alpine`（Node 20），创建并启动容器 `fn-tunnel-gateway`：
  `Up (healthy)`、`0.0.0.0:18081->18081/tcp`、`image=node:20-alpine`；
- 首次安装已由 `cmd/install_callback` 在应用共享配置目录生成公开模板配置
  （属主为应用包用户，644；完成首次设置后写为 600）；将原 `linux/` 部署的真实配置迁入后内容哈希与备份一致；
- 实测 Compose 变量传入正确：容器以 fnOS 分配的专用包用户（`TRIM_UID:TRIM_GID`）运行、
  `TRIM_DATA_SHARE_PATHS` 指向应用共享配置目录（`<存储卷>/@appshare/fn-tunnel-gateway/config`）、
  `/app` 只读挂载、配置目录读写挂载；`read_only=true`、`cap_drop=["ALL"]`、`no-new-privileges:true`、`/tmp` tmpfs 均生效；
- `appcenter-cli stop fn-tunnel-gateway` → 状态 `stopped`、容器 `Exited (0)`、网关日志记录 `SIGTERM` 优雅退出；
  `appcenter-cli start fn-tunnel-gateway` → 状态 `running`、容器再次 `Up (healthy)`、日志重新 `server.listen`；
- `/healthz` 返回 `{"status":"ok"}`、`/readyz` 返回 `{"status":"ready"}`、`/` 返回网关状态页；
- 1.0.1/1.0.2/1.0.3 在 `trim-default` 网络下，在运行中的应用容器内用其 Node 20 以真实配置令牌连接 `ws://127.0.0.1:18081/wisp/`：
  有效令牌收到 `STATE READY`（`stateCode=0`，4 字节帧）；无效令牌被拒绝并返回 `HTTP 403`；
- `appcenter-cli uninstall fn-tunnel-gateway` 成功清理 `/var/apps/fn-tunnel-gateway` 与 `<存储卷>/@appcenter/fn-tunnel-gateway`；
  实测卸载后应用共享配置目录仍保留（因此卸载前请备份配置）；
- 真机首次安装曾暴露「只读 `/app` 下 `/app/config` 挂载点不存在导致容器 exit 128」的问题，
  已通过随包提供空目录 `gateway/config` 作为挂载点修复，并加入自动化测试；修复后重新安装启动成功。

**尚未实测（如实说明）：**

- 应用中心网页版「手动安装」的界面交互与桌面图标点击（已确认应用已注册、`app/target/ui` 与图标文件已安装，且接口/健康检查正常）；
- FN Connect「快捷访问」到 Windows / Android 客户端的端到端连接（容器名 `fn-tunnel-gateway`、端口 18081 与机制保持不变，但本次未操作客户端）；
- 通过应用中心界面/商店触发的真正“覆盖升级”（`appcenter-cli install-fpk` 对已安装应用会跳过、不执行升级；本次通过多次卸载/安装验证了更彻底的替换场景）与文件管理器对共享配置的图形化编辑；
- 卸载后共享配置是否在更广场景下始终保留（本次观察到保留，仍建议先备份）。
- 通过飞牛开发者中心复审/发布上线（1.0.0 审核被指出自定义 Docker bridge 问题；1.0.1 已改为复用
  `trim-default` 网络并在真机验证无新增网络；1.0.2 补充免费隧道/速率/Windows 与 Android Release 下载页说明；
  1.0.3 完成首次安全设置/默认拒绝全部目标/拒绝公开示例令牌/端口风险提示整改并在真机验证；最终复审结果以平台为准）。
- 通过真实浏览器对首次设置页（HTML/CSS/JS 交互、复制密钥按钮、iframe 内渲染）的可视化点击验证（本次通过 HTTP/API/HTML 与真机接口验证，未操作可视化浏览器）。

## 10. 官方参考链接

- 飞牛应用开放平台文档首页：<https://developer.fnnas.com/docs/guide/>
- [准备工作](https://developer.fnnas.com/docs/quick-started/prerequisites/) ·
  [创建应用](https://developer.fnnas.com/docs/quick-started/create-application/) ·
  [测试应用](https://developer.fnnas.com/docs/quick-started/test-application/) ·
  [应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/) ·
  [上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)
- 开发工具：[fnpack](https://developer.fnnas.com/docs/cli/fnpack/) ·
  [appcenter-cli](https://developer.fnnas.com/docs/cli/appcentercli/)
- 应用案例：[Docker 应用案例](https://developer.fnnas.com/docs/examples/docker/) ·
  [Native 应用案例](https://developer.fnnas.com/docs/examples/native/)
- 开发指南：[Manifest](https://developer.fnnas.com/docs/core-concepts/manifest/) ·
  [环境变量](https://developer.fnnas.com/docs/core-concepts/environment-variables/) ·
  [应用权限](https://developer.fnnas.com/docs/core-concepts/privilege/) ·
  [应用资源](https://developer.fnnas.com/docs/core-concepts/resource/) ·
  [应用入口](https://developer.fnnas.com/docs/core-concepts/app-entry/) ·
  [图标](https://developer.fnnas.com/docs/core-concepts/icon/) ·
  [常见问题](https://developer.fnnas.com/docs/faq/)
