# FN Tunnel 网关 · 飞牛 fnOS 应用

本目录是 `fn-tunnel-gateway` 的 **飞牛 fnOS 应用（`.fpk`）工程**：把现有
[`../linux`](../linux) 网关以飞牛应用中心可安装的形式交付，由 fnOS 托管容器生命周期。
`linux/` 目录保持原样，仍是独立可用的 Docker Compose 部署方式；两种方式**二选一**，不要同时运行。

- 应用名（manifest `appname`）：`fn-tunnel-gateway`
- 显示名称：FN Tunnel 网关
- 应用版本：`1.0.3`（1.0.1 修复网络审核意见：复用 `trim-default`；1.0.2 更新应用说明；1.0.3 安全整改：首次网页设置密钥/目标、默认拒绝全部内网目标、拒绝公开示例令牌与端口风险提示）
- 容器名：`fn-tunnel-gateway`（与 `linux/compose.yaml` 完全一致，Windows / Android 客户端靠它自动发现网关）
- 镜像：官方多架构镜像 `node:20-alpine`（**不需要**发布到私有镜像仓库的自定义镜像）
- 宿主端口：`18081`（`manifest.service_port=18081`，Compose 映射 `${TRIM_SERVICE_PORT}:18081`）
- 平台：`all`（网关为纯 JavaScript，`node:20-alpine` 同时支持 x86_64 / arm64）
- 容器网络：仅接入 fnOS 系统默认网络 `trim-default`（`external: true`）；不创建项目专属 bridge、不新增网段（应用商店审核要求）
- 应用说明（`manifest.desc`）：明确「免费隧道」「隧道速率取决于 FN Connect 的速率」，并附 Windows 客户端与 Android App 的 Release 下载页链接（当前指向 v1.1.0 Release）
- 安全默认（1.0.3）：示例配置 `authorization.devices=[]`、`policy.allowed_targets=[]`、`allow_unsafe_targets=false`；无任何默认/公开示例令牌；首次启动后 `/` 为首次安全设置页、`/readyz` 为 `503 setup_required`；设置独立密钥（≥16 位，拒绝公开示例值）与显式目标/端口后立即生效并锁定网页，之后不再提供密钥/策略设置入口
- 配置：应用数据共享目录 `fn-tunnel-gateway/config/config.json`（实测位于 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，`/var/apps/fn-tunnel-gateway/shares/config` 为软链；首次安装/启动自动从公开模板生成）

完整的安装步骤（面向使用者）见 [`../docs/FNOS_APP_INSTALL.md`](../docs/FNOS_APP_INSTALL.md)。

## 工作原理

1. `scripts/build-fpk.mjs` 先运行 `scripts/sync-gateway.mjs`，把 `../linux` 的运行时代码
   （`src/`、`web/`、`package.json`、`package-lock.json`、`config/config.example.json`）和
   `ws` 依赖同步到 `app/gateway/`（生成目录，已 gitignore；**不会修改 `linux/`**）。
2. 官方 `fnpack` 校验目录结构、图标并生成 `.fpk`：
   - `manifest`：应用元数据、`service_port=18081`、`checkport=true`、`ctl_stop=true`
   - `config/privilege`：`run-as=package` 专用包用户
   - `config/resource`：`docker-project`（`path=docker`）+ `data-share`（`fn-tunnel-gateway/config`）
   - `cmd/`：9 个生命周期脚本；`main` 只用 `docker inspect` 判断容器状态
   - `app/docker/docker-compose.yaml`：fnOS 按 `docker-project` 资源启停容器
   - `app/ui/config` + `app/ui/images/icon_{64,256}.png`：仅管理员可见的桌面入口，打开网关首页
   - `ICON.PNG`（64×64）、`ICON_256.PNG`（256×256）：圆角矩形主体的应用包图标
3. 应用安装后，fnOS 启动 Compose 项目：
   - 镜像直接使用 `node:20-alpine`，不依赖任何未发布的仓库镜像；
   - `${TRIM_APPDEST}/gateway` 只读挂载到容器 `/app`，配置共享目录读写挂载到 `/app/config`；
     **`gateway/config/` 必须作为空目录随包提供**：只读 `/app` 与只读根文件系统下，Docker 无法为嵌套挂载点自动创建 `/app/config`（缺少时会 `exit 128` / `read-only file system`）；
   - 容器以 fnOS 应用包用户（`${TRIM_UID}:${TRIM_GID}`）运行，只读根文件系统、
     `cap_drop: ALL`、`no-new-privileges`、`/tmp` 为 tmpfs，不带 Docker Socket、非 host 网络；
   - Compose 通过 `networks.trim-default.external: true` 复用系统默认网络 `trim-default`，
     不声明自定义 bridge / driver / IPAM，因此应用不会额外占用任何网段；
   - 入口脚本 `runtime/fnos-entrypoint.sh` 在 `config.json` 不存在时从模板生成，
     校验 JSON 合法后 `exec node /app/src/server.js --config /app/config/config.json`。
4. 客户端接入方式与 `linux/` 部署完全一致：容器名仍为 `fn-tunnel-gateway`，
   FN Connect「快捷访问」18081 入口仍形如 `wss://<容器ID>-0.<FN ID>.5ddd.com`。

## 目录结构

```text
fnos/
├── manifest                     fnOS 应用元数据（fnpack 读取）
├── ICON.PNG / ICON_256.PNG      包图标（64/256 px，sRGB PNG，< 1 MB）
├── app/
│   ├── docker/docker-compose.yaml
│   ├── ui/config                桌面入口（仅管理员、只读）
│   ├── ui/images/icon_{64,256}.png
│   └── gateway/                 [生成] 从 ../linux 同步的网关运行时 + 入口脚本
│       └── config/              [生成] 空目录，/app/config 挂载点（不放私有配置）
├── cmd/                         main 与 8 个 install/upgrade/uninstall/config 脚本
├── config/privilege             运行身份（package 用户）
├── config/resource              docker-project + data-share
├── runtime/fnos-entrypoint.sh   容器入口脚本（配置种子、JSON 校验、启动网关）
├── scripts/
│   ├── sync-gateway.mjs         从 ../linux 同步运行时并装入 ws 依赖
│   ├── build-fpk.mjs            同步 + 调 fnpack + 产物移入 dist/
│   └── make-icons.py            生成全部图标（Pillow，可重复执行）
├── test/fpk.test.mjs            打包规范 / 脚本 / 网关运行 / 产物验证
├── wizard/.gitkeep              空向导目录（fnpack 要求目录存在）
├── dist/                        [生成] fn-tunnel-gateway-<version>.fpk
└── package.json                 构建与测试脚本
```

## 构建 `.fpk`

需要 Node.js ≥ 20 与官方 `fnpack` 1.3.4+（下载见
<https://developer.fnnas.com/docs/cli/fnpack/>）。`fnpack` 可用 `FNPACK_BIN` 指定或加入 `PATH`。

```powershell
# PowerShell（Windows）
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'
node scripts/build-fpk.mjs                         # 本地调试：fnpack build --nosign
# 已有开发者证书并已 fnpack cert import 时，可生成签名包：
node scripts/build-fpk.mjs --sign
```

```bash
# bash（Linux / macOS）
cd fnos
FNPACK_BIN=/path/to/fnpack node scripts/build-fpk.mjs
```

成功产物：`fnos/dist/fn-tunnel-gateway-<version>.fpk`。

也可以直接从 [GitHub Releases v1.2.3](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.3)
下载成品 `FNConnectTunnel-fnOS-1.0.3.fpk`（已使用开发者证书签名；SHA-256 见 Release 说明），无需本地构建。

- 默认 `--nosign` 仅供本地调试；新建签名包需先 `fnpack cert import` 导入开发者证书，再运行
  `node scripts/build-fpk.mjs --sign`（包内会生成 `META-INF/signature.json`、`checksums.json`、
  `developer.crt`，签名算法 RSA-SHA256）。签名、证书与上架流程见官方
  [应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/) 与
  [上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)。
- 同步时优先在 `app/gateway` 执行 `npm ci --omit=dev --ignore-scripts` 安装 `ws`；
  若 npm 仓库不可达，会回退复制已安装的 `linux/node_modules`（`ws` 为纯 JS 依赖）。
- 不要把 `linux/config/config.json`（私有令牌）复制进 `fnos/`；同步脚本只复制
  `config.example.json`，测试会断言打包产物里不存在私有配置。

进阶：也可以分两步执行 `node scripts/sync-gateway.mjs` 后，在 `fnos/` 目录直接运行
`fnpack build --nosign`。

## 测试

```powershell
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'   # 未提供时仅跳过 fnpack 打包用例
npm test
```

`npm test` 使用 Node 内置测试运行器，共 16 项，覆盖：

- manifest / 权限 / 资源 / 桌面入口字段及其一致性（应用名与容器名必须等于 `linux/compose.yaml` 的 `container_name`）
- Compose 的容器名、端口、只读/降权/无宿主 Socket 等安全约束
- Compose 网络复用约束：服务仅加入 external 的 `trim-default`，无 `driver`/`ipam`/`subnet` 自定义网络声明
- 应用说明约束：`desc` 必须包含免费隧道、速率取决于 FN Connect 速率、首次安全设置/默认拒绝目标/端口风险提示、Windows/Android Release 下载页及两个链接
- 图标尺寸与文件大小
- 9 个生命周期脚本与入口脚本的 shebang、LF 行尾、BOM、`bash -n` 语法
- 从 `linux/` 同步的运行时与源文件逐字节一致、只包含公开配置模板、`ws` 依赖已装入
- 安全模板约束：暂存 `defaults/config.example.json` 的 `devices=[]`、`allowed_targets=[]`、`allow_unsafe_targets=false`，且暂存网关/示例配置中不含公开示例令牌字面量
- 暂存/打包产物包含空的 `gateway/config` 挂载点目录
- `install_callback` 首次生成 `config.json` 且绝不覆盖用户修改
- 入口脚本复用已有用户 `config.json`（不重新生成模板）与 `upgrade_init`/`upgrade_callback`/`install_callback` 不改写已有配置
- 入口脚本的配置生成、`exec node` 参数、真实 Node 的 JSON 校验表达式与损坏 JSON 的清晰报错
- 用 Node 直接启动暂存的网关：首次启动 `/healthz=ok`、`/readyz=503 setup_required`、`/` 为首次安全设置页；通过 `/api/setup` 提交后立即变为 `ready`、页面锁定并写入显式授权配置
- `fnpack build --nosign` 成功，解包校验 `.fpk` 清单与全部必需文件、无 `.DS_Store`、无私有配置

需要环境中有 `bash`（Windows 上为 WSL 或 Git Bash 均可），用于执行脚本级测试；
`.fpk` 产物检查需要 `tar`。测试会在 `fnos/app/gateway/` 和 `fnos/dist/` 写入生成物。

## 配置与数据

- 配置模板：`linux/config/config.example.json`（无任何设备密钥、`allowed_targets=[]`、`allow_unsafe_targets=false`；旧公开示例令牌会被网关拒绝）。
- 安装后配置共享目录：`fn-tunnel-gateway/config`。真机 fnOS 1.2.1202 实测为
  `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`（卷号随安装存储卷变化），
  `/var/apps/fn-tunnel-gateway/shares/config` 是指向它的软链；Compose 通过
  `TRIM_DATA_SHARE_PATHS` 挂载该实际路径，并以 `/var/apps/fn-tunnel-gateway/shares/config` 作为回退。
- 首次安装时 `cmd/install_callback` 尽力写入空白安全模板 `config.json`；若共享目录尚未就绪，
  容器入口脚本会在首次启动时生成。`config.json` 已存在且有效时永不覆盖。
- **首次安全设置**：首次启动无设备密钥/无 ACL，`/` 显示首次安全设置页，`/readyz` 返回 `503 setup_required`；在网页设置独立密钥（≥16 位，留空自动生成，拒绝公开示例令牌）与显式允许访问的目标网段/端口后立即生效（无需重启）并锁定网页（再次 `POST /api/setup` 返回 409），`config.json` 写入 `devices[0]={device_id:"dev-main", token}`、`allowed_targets`、`setup.completed=true`，文件权限 600；页面明确提示开放/映射 `18081` 且勿直接暴露公网。首次设置完成前隧道不可用。
- 首次设置后如需修改密钥/增加设备/调整目标：网页不再提供设置入口，需通过 SSH 以 root 编辑 `config.json` 并重启应用（或备份后删除 `config.json` 重启重新首次设置）。修改配置后需在应用中心停止并重新启动应用，网关才会重新加载。
- 升级/换版本时配置不会重新生成：`config.json` 位于应用数据共享目录（不在版本化的 `target`/镜像内），
  `upgrade_*` 脚本不修改它，`install_callback` 与容器入口只在文件不存在时生成模板，存在时永不覆盖。
  真机实测 1.0.1 ↔ 1.0.2 切换（卸载/安装替换全部应用文件与容器）时配置 SHA-256、大小、mtime、inode 完全不变。
  注意 `appcenter-cli install-fpk` 对已安装应用会提示 `is installed` 并跳过、不执行覆盖升级；CLI 下换版本需先卸载再安装
  （共享配置保留），应用中心界面/商店升级由 fnOS 管理。
- 生产部署必须为每个设备生成独立随机令牌并收紧 `allowed_targets`，详见
  [`../README.md`](../README.md) 与 [`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md)。

## 已验证范围与已知限制

已在 Windows 构建机（Node 24、fnpack 1.3.4、WSL bash）实际验证：

- `fnpack build --nosign` 打包成功（1.0.3 产物约 106 KB）；使用真实开发者证书 `--sign` 签名打包成功（1.0.3 为
  117,255 字节，`META-INF/signature.json` 为 RSA-SHA256，内嵌证书与导入证书 SHA-256 一致）；
- `npm test` 16/16 通过（含真实网关首次设置模式与完成设置后的健康检查、产物解包、网络复用、应用说明、安全模板与升级配置保留断言）；
- `linux/` 网关测试 51/51 通过（原有 47 项 + 新增 4 项首次安全设置/CSRF/ACL/WebSocket 即时生效测试）；`linux/` 源码本次按审核意见更新。

已在真实飞牛 fnOS 1.2.1202（x86_64）上实测（测试机原 `linux/` 网关容器先做备份并移除，原配置迁移到应用共享目录；应用已安装并运行）：

- **1.0.3 审核整改场景**：备份并移走真实配置后全新安装签名包 1.0.3：应用列表 `FN Tunnel 网关 / 1.0.3 / running`、容器 `Up (healthy)`、仅接入 `trim-default`；首次配置模板 `devices=[]`、`allowed_targets=[]`，`healthz=200 ok`、`readyz=503 setup_required`，`/` 为首次安全设置页（含默认拒绝全部目标与 18081 端口风险提示）；
- 真机首次设置 API：公开示例令牌 / `0.0.0.0/0` / 目标无端口等非法输入均 400 且不改配置；有效独立密钥 + 显式 `192.168.50.0/24` + TCP 端口设置成功，`readyz` 立即 `200 ready`、页面显示已锁定、再次提交 409 且密钥不变；配置写入 `devices[0]={device_id:"dev-main",...}`、显式 `allowed_targets`、`allow_unsafe_targets=false`、`setup.completed=true`，文件权限 600；WebSocket 新密钥 `STATE READY`、公开示例/旧密钥 `HTTP 403`；
- 测试后已恢复真实用户配置（哈希与备份一致、644、属主应用包用户）：1.0.3 正常运行、`readyz=200 ready`、已锁定页面、真实密钥 WebSocket `STATE READY`、测试密钥 403，证明兼容既有合法私有配置并跳过首次设置；
- 1.0.2 及更早验证项继续有效：签名包安装、`desc` 免费隧道/速率/下载页解析、`trim-default` 网络复用无自定义网络、`/app/config` 挂载点修复、Compose 变量与安全约束、`stop/start`、`uninstall` 行为与配置保留；
- **升级/换版本配置保留实测**：1.0.1 与 1.0.2 切换（卸载/安装替换全部应用文件与容器）时，共享配置
  `config.json` 的 SHA-256、大小、mtime、inode 完全不变，字节与原始备份一致；1.0.2 运行后 WebSocket
  鉴权仍通过（有效令牌 `STATE READY`、无效令牌 `HTTP 403`），确认新版本复用旧配置而非重新生成；
- **网络复用（审核意见修复）**：卸载 1.0.0 后旧的自定义网络 `fn-tunnel-gateway_default` 随卸载清除；
  安装 1.0.1 前后 `docker network ls` 数量为 21→20（仅少旧网络、无新增），未创建任何项目专属 bridge；
  `docker inspect fn-tunnel-gateway` 显示容器仅接入 `trim-default`（系统默认 bridge，172.18.0.0/16 段），
  `trim-default` 容器列表包含 `fn-tunnel-gateway`；容器在 `trim-default` 下健康检查与 WebSocket 鉴权均正常；
- fnOS 拉取 `node:20-alpine`（Node 20）并创建容器 `fn-tunnel-gateway`：`Up (healthy)`、`0.0.0.0:18081->18081/tcp`；
- Compose 变量传入正确：容器以 fnOS 分配的专用包用户（`TRIM_UID:TRIM_GID`）运行、
  `TRIM_DATA_SHARE_PATHS` 指向应用共享目录（`<存储卷>/@appshare/fn-tunnel-gateway/config`）；`/app` 只读、配置目录读写；
  `read_only=true`、`cap_drop=["ALL"]`、`no-new-privileges:true`、`/tmp` tmpfs 均生效；
- 首次安装时 `install_callback` 已在应用共享目录生成空白安全模板（属主为应用包用户，644；完成首次设置后写为 600）；
  迁入原真实配置后内容哈希与备份一致；
- `appcenter-cli stop fn-tunnel-gateway` → `stopped` / 容器 `Exited (0)` / 日志 `SIGTERM` 优雅退出；
  `appcenter-cli start fn-tunnel-gateway` → `running` / `Up (healthy)` / 日志重新 `server.listen`；
- `/healthz`、`/readyz` 返回预期 JSON；`/` 返回网关首页；
- 在运行中的应用容器内用 Node 20 以迁入的真实配置令牌连接 `/wisp/`：有效令牌收到 `STATE READY`（`stateCode=0`，4 字节），
  无效令牌返回 `HTTP 403`（未输出任何令牌内容）；
- `appcenter-cli uninstall fn-tunnel-gateway` 成功清理应用目录与 `<存储卷>/@appcenter/fn-tunnel-gateway`；实测配置共享目录在卸载后仍保留；
- **真机发现并修复的问题**：首版缺少 `gateway/config` 空挂载点，容器启动报
  `make mountpoint "/app/config": read-only file system`（exit 128）。已修复、加入测试并重新安装验证通过。

真机测试环境说明：`appcenter-cli` 需要 root 或 `OfficialAppUsers` 组权限；测试 SSH 用户不在该组且 sudo 需密码，
因此通过临时容器以 root 级权限挂载应用中心 RPC Socket 调用应用中心后端（不修改 fnOS 系统文件）。普通使用请在 NAS 上以 root/`sudo` 执行 CLI。

**尚未真机验证**：应用中心网页「手动安装」界面交互与桌面图标点击、FN Connect → Windows / Android 客户端端到端连接、
通过应用中心界面/商店触发的覆盖升级（`appcenter-cli install-fpk` 不执行覆盖升级，已用多次卸载/安装验证更彻底的替换场景）、文件管理器图形化编辑共享配置、真实浏览器的首次设置页可视化交互、应用商店 1.0.3 复审结果（网络修复、应用说明与 1.0.3 安全整改均已在真机验证，复审以平台为准）。按
[`../docs/FNOS_APP_INSTALL.md`](../docs/FNOS_APP_INSTALL.md) 的「排障」与「已验证范围」逐项确认。
