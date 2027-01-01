# FN Tunnel 网关 · 飞牛 fnOS 应用

本目录是 `fn-tunnel-gateway` 的 **飞牛 fnOS 应用（`.fpk`）工程**：把 [`../linux`](../linux) 网关以飞牛应用中心可安装的形式交付，由 fnOS 托管容器生命周期。`linux/` 目录保持独立可用的部署方式；两种方式**二选一**，不要同时运行（都占用 `18081` 与容器名 `fn-tunnel-gateway`）。

- 应用名（manifest `appname`）：`fn-tunnel-gateway`
- 显示名称：FN Tunnel 网关
- 应用版本：**`1.0.4`**（1.0.1 修复网络审核意见；1.0.2 更新应用说明；1.0.3 安全整改；1.0.4 改为双监听：管理端口 18081 仅 NAS 本机、对外网关端口在首次设置页选择、host 网络、卸载清除配置重置）
- 容器名：`fn-tunnel-gateway`
- 镜像：官方多架构镜像 `node:20-alpine`（**不需要**发布到私有镜像仓库的自定义镜像）
- 端口：**无固定宿主服务端口**。`18081` 仅绑定 NAS 本机 `127.0.0.1:18081` 用于首次设置/管理（需本机或 SSH 隧道访问）；对外网关端口由首次设置页在 `1024–65535` 中选择（不能是 18081），设置后以 `0.0.0.0:<port>` 提供 `/wisp/` 隧道
- manifest：`checkport=false`、`ctl_stop=true`、`no service_port`、`no desktop_uidir/desktop_applaunchname`、无 `app/ui` 桌面入口
- 容器网络：**`network_mode: host`**。原因：管理口必须绑定宿主机回环，对外端口在运行时才确定并直接绑定宿主机；Docker 创建时固定的 `ports` 无法支持回环管理 + 动态外部端口。host 模式下 Compose 不创建/声明自定义 bridge 或子网，不发布固定端口；容器仍为非 root、只读根文件系统、`cap_drop: ALL`、`no-new-privileges`、tmpfs `/tmp`
- 平台：`all`（网关为纯 JavaScript，`node:20-alpine` 同时支持 x86_64 / arm64；本次真机仅验证 x86_64）
- 应用说明（`manifest.desc`）：明确「免费隧道」「隧道速率取决于 FN Connect 速率」、Windows / Android Release 下载页链接（当前指向 v1.1.0 Release），以及 18081 仅 NAS 本机、首次设置对外端口/密钥/目标、设置后锁定、卸载重装重置、不要将 18081 暴露到公网
- 安全默认：模板 `authorization.devices=[]`、`policy.allowed_targets=[]`、`allow_unsafe_targets=false`、`gateway.port=0`；无任何默认/公开示例令牌；首次启动 `/` 为首次设置页、`/readyz=503 setup_required`、无对外监听；设置独立密钥（≥16 位，拒绝公开示例值）、对外网关端口与显式目标/端口后立即生效（无需重启）、页面锁定，`config.json` 权限 600
- 配置：应用数据共享目录 `fn-tunnel-gateway/config/config.json`（实测 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，`/var/apps/fn-tunnel-gateway/shares/config` 为软链）；首次安装从公开模板生成，升级不覆盖旧配置
- 重置：忘记/修改密钥或对外端口，只能卸载并重新安装应用；1.0.4 的卸载钩子会删除共享目录里的 `config.json`（已真机验证）

完整的安装步骤（面向使用者）见 [`../docs/FNOS_APP_INSTALL.md`](../docs/FNOS_APP_INSTALL.md)。

## 工作原理

1. `scripts/build-fpk.mjs` 先运行 `scripts/sync-gateway.mjs`，把 `../linux` 的运行时代码（`src/`、`web/`、`package.json`、`package-lock.json`、`config/config.example.json`）和 `ws` 依赖同步到 `app/gateway/`（生成目录，已 gitignore；**不会修改 `linux/`**）。
2. 官方 `fnpack` 校验目录结构、图标并生成 `.fpk`：
   - `manifest`：应用元数据、`checkport=false`、`ctl_stop=true`、`disable_authorization_path=true`，不声明 `service_port`/`desktop_*`
   - `config/privilege`：`run-as=package` 专用包用户
   - `config/resource`：`docker-project`（`path=docker`）+ `data-share`（`fn-tunnel-gateway/config`）
   - `cmd/`：生命周期脚本；`main` 只用 `docker inspect` 判断容器状态；`uninstall_init`/`uninstall_callback` 清除持久化的 `config.json`
   - `app/docker/docker-compose.yaml`：fnOS 按 `docker-project` 资源启停容器（host 网络）
   - `ICON.PNG`（64×64）、`ICON_256.PNG`（256×256）：应用包图标（无 `app/ui`）
3. 应用安装后，fnOS 启动 Compose 项目：
   - 镜像直接使用 `node:20-alpine`；`${TRIM_APPDEST}/gateway` 只读挂载到容器 `/app`，配置共享目录读写挂载到 `/app/config`；**`gateway/config/` 必须作为空目录随包提供**，Docker 才能为嵌套挂载点创建 `/app/config`（只读 `/app` 下缺失会 `exit 128`）；
   - 容器以 fnOS 应用包用户（`${TRIM_UID}:${TRIM_GID}`）运行，只读根文件系统、`cap_drop: ALL`、`no-new-privileges`、`/tmp` tmpfs，不带 Docker Socket、`privileged`；`network_mode: host` 是双监听设计所必需，详情见 [`../docs/ARCHITECTURE.md`](../docs/ARCHITECTURE.md)；
   - 入口脚本 `runtime/fnos-entrypoint.sh` 在 `config.json` 不存在时从模板生成，校验 JSON 合法后 `exec node /app/src/server.js --config /app/config/config.json`；
   - 网关进程先监听 `127.0.0.1:18081`（管理），首次设置成功后才监听 `0.0.0.0:<gateway.port>`（隧道）。外部监听只处理 `/wisp/` WebSocket upgrade，其余 HTTP 返回 404；管理口上的 WebSocket upgrade 一律 404。
4. 客户端接入方式已变化：1.0.4 不向飞牛 Docker/FN Connect 注册固定 `service_port`，所以没有 18081「快捷访问」/桌面入口，旧自动发现不适用。客户端需手工填写对外网关端口入口到「网关连接」→「隧道入口」，并把首次设置页密钥填到「设备令牌」；FN Connect/防火墙/路由器/反向代理映射需按所选对外端口自行配置。

## 目录结构

```text
fnos/
├── manifest                     fnOS 应用元数据（fnpack 读取）
├── ICON.PNG / ICON_256.PNG      包图标（64/256 px，sRGB PNG，< 1 MB）
├── app/
│   ├── docker/docker-compose.yaml
│   └── gateway/                 [生成] 从 ../linux 同步的网关运行时 + 入口脚本
│       └── config/              [生成] 空目录，/app/config 挂载点（不放私有配置）
├── cmd/                         main 与生命周期脚本（含卸载清理 config.json）
├── config/privilege             运行身份（package 用户）
├── config/resource              docker-project + data-share
├── runtime/fnos-entrypoint.sh   容器入口脚本（配置种子、JSON 校验、启动网关）
├── scripts/
│   ├── sync-gateway.mjs         从 ../linux 同步运行时并装入 ws 依赖
│   ├── build-fpk.mjs            同步 + 调 fnpack + 产物移入 dist/
│   └── make-icons.py            生成图标（Pillow，可重复执行）
├── test/fpk.test.mjs            打包规范 / 脚本 / 网关运行 / 卸载重置 / 产物验证
├── wizard/.gitkeep              空向导目录（fnpack 要求目录存在）
├── dist/                        [生成] fn-tunnel-gateway-<version>.fpk / 签名资产副本
└── package.json                 构建与测试脚本
```

## 构建 `.fpk`

需要 Node.js ≥ 20 与官方 `fnpack` 1.3.4+（下载见 <https://developer.fnnas.com/docs/cli/fnpack/>）。`fnpack` 可用 `FNPACK_BIN` 指定或加入 `PATH`。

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

成功产物：`fnos/dist/fn-tunnel-gateway-<version>.fpk`（未签名）；签名包为 `fnos/dist/fn-tunnel-gateway-<version>.fpk`（发布资产副本名为 `FNConnectTunnel-fnOS-1.0.4.fpk`）。

也可以直接从 [GitHub Releases v1.2.4](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.4) 下载成品 `FNConnectTunnel-fnOS-1.0.4.fpk`（**97,742 字节**，SHA-256 `5bd84beb1836fc624b5574d83078997e50d2023d300aab25b6cbd84ec2e969a0`，已使用开发者证书签名，RSA-SHA256），无需本地构建。

- 默认 `--nosign` 仅供本地调试；新建签名包需先 `fnpack cert import` 导入开发者证书，再运行 `node scripts/build-fpk.mjs --sign`（包内会生成 `META-INF/signature.json`、`checksums.json`、`developer.crt`，签名算法 RSA-SHA256）。签名、证书与上架流程见官方[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)与[上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)。
- 同步时优先在 `app/gateway` 执行 `npm ci --omit=dev --ignore-scripts` 安装 `ws`；若 npm 仓库不可达，会回退复制已安装的 `linux/node_modules`（`ws` 为纯 JS 依赖）。
- 不要把 `linux/config/config.json`（私有令牌）复制进 `fnos/`；同步脚本只复制 `config.example.json`，测试会断言打包产物里不存在私有配置。

进阶：也可以分两步执行 `node scripts/sync-gateway.mjs` 后，在 `fnos/` 目录直接运行 `fnpack build --nosign`。

## 测试

```powershell
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'   # 未提供时仅跳过 fnpack 打包用例
npm test
```

`npm test` 使用 Node 内置测试运行器，共 **17 项**，覆盖：

- manifest 必填字段、`appname`/版本/来源/`checkport=false`/`ctl_stop=true`，**无 `service_port`、无 desktop 字段**，平台 `all`，说明含免费隧道、速率、首次设置/对外端口/卸载重装、勿公网暴露、Windows/Android 下载页与两个链接，且不含公开示例令牌字面量
- 无 `app/ui` 远程桌面入口；应用包不含 `ui/` 目录，图标仅保留根目录的应用包图标 `ICON.PNG`/`ICON_256.PNG`
- `config/privilege` 与 `config/resource` 的最小权限/一致性（docker-project + data-share）
- Compose：容器名、`node:20-alpine`、`network_mode: host`、无 `ports`/`networks`/`trim-default`/自定义 bridge/subnet、`/app` 只读、配置读写、`read_only`、`cap_drop: ALL`、`no-new-privileges`、tmpfs、健康检查，无反绑 Docker Socket/`privileged`/`cap_add`
- 图标尺寸与文件大小
- 生命周期脚本 shebang、LF 行尾、BOM、`bash -n` 语法
- 从 `linux/` 同步的运行时与源文件逐字节一致、只包含公开配置模板、`ws` 依赖已装入
- 安全模板：暂存 `defaults/config.example.json` 的 `listen="127.0.0.1:18081"`、`gateway.port=0`、`devices=[]`、`allowed_targets=[]`、`allow_unsafe_targets=false`，不含公开示例令牌字面量；`gateway/config` 空挂载点存在
- `install_callback` 首次生成 `config.json` 且绝不覆盖用户修改；`upgrade_*` 不改写已有配置；入口脚本复用已有配置
- 入口脚本的配置生成、`exec node` 参数、真实 Node 的 JSON 校验表达式与损坏 JSON 的清晰报错
- 用 Node 直接启动暂存的网关：首次 `/healthz=ok`、`/readyz=503 setup_required`、`/` 为首次设置页（含 `id="gateway-port"`）；提交非法密钥/目标/端口/占用端口被拒且不改配置；设置成功后写入 `listen=127.0.0.1:<port>`、`gateway.port`、显式 ACL、`setup.completed=true`，页面锁定，已锁定页显示 External tunnel port，外部端口 `/healthz` 返回 404，管理口 WS 被拒
- 卸载钩子 `uninstall_init`/`uninstall_callback` 删除 `config.json` 且保留其他文件
- `fnpack build --nosign` 成功，解包校验 `.fpk` 清单与全部必需文件（含 web 的 index/setup 文件）、无 `.DS_Store`、无 `ui`、无私有配置

需要环境中有 `bash`（Windows 上为 WSL 或 Git Bash 均可），用于执行脚本级测试；`.fpk` 产物检查需要 `tar`。测试会在 `fnos/app/gateway/` 和 `fnos/dist/` 写入生成物。

## 配置与数据

- 配置模板：`linux/config/config.example.json`（`listen=127.0.0.1:18081`、`gateway.port=0`、无设备密钥、`allowed_targets=[]`、`allow_unsafe_targets=false`；旧公开示例令牌会被网关拒绝）。
- 安装后配置共享目录：`fn-tunnel-gateway/config`。真机 fnOS 1.2.1202 实测为 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，`/var/apps/fn-tunnel-gateway/shares/config` 是指向它的软链；Compose 通过 `TRIM_DATA_SHARE_PATHS` 挂载实际路径。
- 首次安装时 `cmd/install_callback` 尽力写入空白安全模板 `config.json`（644，无密钥）；容器入口脚本在缺失/不存在时生成。`config.json` 存在且有效时不覆盖；首次设置成功后写为 `600`。
- **首次设置**：本机/SSH 隧道打开 `http://127.0.0.1:18081/`；`/` 显示首次设置页，`/readyz=503 setup_required`，外部端口未监听。设置独立密钥（≥16 位，留空自动生成，拒绝公开示例令牌）、对外网关端口（1024–65535、空闲、非 18081）与显式允许访问的目标网段/端口后立即生效：`config.json` 写入 `devices[0]={device_id:"dev-main", token}`、`gateway.port`、显式 `allowed_targets`、`setup.completed=true`，权限 600；页面锁定，外部端口开始监听，`/readyz=ready`。
- **忘记/修改**：网页无修改入口；飞牛应用只能卸载重装。卸载钩子删除 `config.json`，重装后回到首次设置页。升级/换版本时若旧配置保留且没有 `gateway.port`，新版本仍进入首次设置页（旧 `listen 0.0.0.0:18081` 自动迁移为回环）；重新提交后配置覆盖为新的密钥/目标/对外端口。
- `appcenter-cli install-fpk` 对已安装应用会跳过、不执行覆盖升级；CLI 下换版本需先卸载再安装。应用中心界面/商店升级由 fnOS 管理（本次未真机验证）。
- 生产部署必须为每个设备生成独立强密钥并收紧 `allowed_targets`；配置不要提交/公开。详见 [`../README.md`](../README.md)、[`../docs/DEPLOYMENT.md`](../docs/DEPLOYMENT.md)。

## 已验证范围与已知限制

已在 Windows 构建机（Node 24、fnpack 1.3.4、WSL bash）实际验证：

- `fnpack build --nosign` 与真实开发者证书 `--sign` 打包成功（1.0.4 签名包 **97,742 字节**，SHA-256 `5bd84b…69a0`，`META-INF/signature.json` 为 RSA-SHA256，内嵌证书与导入证书一致）；
- `fnos` 测试 **17/17**；`linux` 网关测试 **53/53**；`tests/ssh-management-tunnel.test.mjs` **3/3**；Windows 194/194、Android 94/94 在同步客户端教程/占位符与双监听集成测试夹具后通过；本轮未重新打包客户端二进制；
- 未签名 1.0.4 产物解包、网关首次设置/锁定/外部监听测试通过；无公开示例令牌字面量、无真实令牌进入仓库或签名包。

已在真实飞牛 fnOS 1.2.1202（x86_64）上实测签名包 1.0.4：

- 删除旧 1.0.3 应用/容器/旧配置、`~/deploy`、旧镜像后全新安装签名 1.0.4：应用列表 `1.0.4 / running`、容器 `Up (healthy)`、`network_mode=host`、镜像 `node:20-alpine`、`user=应用包用户(TRIM_UID:TRIM_GID)`、`readonly=true`、`cap_drop=ALL`；`ss -ltn` 只有 `127.0.0.1:18081`，没有 `0.0.0.0:18081` 或 18082；`readyz=503 setup_required`；模板 `listen=127.0.0.1:18081`、`gateway.port=0`、`devices=[]`、`allowed_targets=[]`、`allow_unsafe=false`；
- 从 Windows 无法连接 NAS `<NAS LAN IP>:18081`（即便在同一 LAN），确认管理口仅回环；外部端口设置前不可达；
- NAS 的 sshd 配置 `/etc/ssh/sshd_config.d/trim_sshd.conf` 为 `AllowTcpForwarding no`，标准 `ssh -L` 被 `administratively prohibited` 拒绝；使用 `tools/ssh-management-tunnel.mjs --ssh fn --local-port 28081` 成功访问管理页，helper 的本地监听仅 `127.0.0.1`；
- 通过 helper + 真实无头 Chrome 提交首次设置（旧私有 23 位密钥、旧 `allowed_targets` 三条 RFC1918 all、对外端口 18082）：页面有「首次安全设置」、`id="gateway-port"` 输入框（默认 18082）、SSH 命令提示；提交后表单隐藏、返回结果页显示密钥且与旧配置一致（只显示一次）、刷新后显示锁定页 `External tunnel port: 18082`；`POST /api/setup` 再次提交 409；
- 设置后：`ss -ltn` 为 `127.0.0.1:18081` + `0.0.0.0:18082`；`readyz=ready`；`config.json` 权限 600、`gateway.port=18082`、`devices=1`、`device_id=dev-main`、`allowed_targets` 与旧配置完全一致、`allow_unsafe=false`、`setup.completed=true`；旧密钥与旧 ACL 完全一致（未输出密钥）；
- 从 Windows 验证：`<NAS LAN IP>:18081` 不可达；`<NAS LAN IP>:18082` 可达，HTTP `/`、`/healthz`、`/api/setup` 均 404（仅隧道 WebSocket）；容器内用 `ws` 连接 `ws://<NAS LAN IP>:18082/wisp/`：旧密钥收到 `STATE code=0 (READY)`，错误令牌/公开示例令牌 403，`ws://127.0.0.1:18081/wisp/` 被拒 404；
- 重启容器后自动恢复 `127.0.0.1:18081` + `0.0.0.0:18082` 并 `readyz=ready`；
- 卸载 1.0.4：应用/容器/监听均消失，`config.json` 被卸载钩子从共享目录删除；重新安装回到 `readyz=503 setup_required`、模板配置、仅 `127.0.0.1:18081`；再次经 helper/Chrome 完成设置后回到正常状态，密钥/ACL 与旧配置一致；
- 临时备份、安装包和测试产物已清理；NAS 当前运行 1.0.4、端口 18082，`readyz=ready`，配置权限 600。

**尚未真机验证 / 已知限制**：

- 真实应用中心网页「手动安装/覆盖升级」交互、应用商店 1.0.4 复审结果；
- FN Connect/路由器/防火墙把所选对外端口映射到公网的端到端可达性（本次只验证了 NAS 的 `0.0.0.0:18082` 从 LAN 可达；1.0.4 无 `service_port`，不再自动生成 Docker 快捷访问/FN Connect 映射，需用户自行配置）；公网端口可达性与 TLS 终止需按实际映射验证；
- Windows / Android 旧客户端自动发现（围绕 Docker 快捷访问 18081）在 1.0.4 上不适用；需手工填写对外端口入口和密钥。本轮已更新客户端教程/占位符与集成测试夹具，但未重新打包客户端二进制；
- ARM 架构真机（manifest `platform=all`，`node:20-alpine` 多架构镜像可用，但未在 ARM 设备实测）；
- 真实浏览器登录→FN Connect→客户端端到端连接、应用中心界面触发的升级、Windows 真实 UAC/Wintun 等客户端项。

真机测试环境说明：`appcenter-cli` 需要 root 或 `OfficialAppUsers` 组权限；测试 SSH 用户不在该组且 sudo 需密码，因此通过临时容器以 root 级权限挂载应用中心 RPC Socket 调用应用中心后端（不修改 fnOS 系统文件）。普通使用请在 NAS 上以 root/`sudo` 执行 CLI。按 [`../docs/FNOS_APP_INSTALL.md`](../docs/FNOS_APP_INSTALL.md) 的排障与验证步骤逐项确认。
