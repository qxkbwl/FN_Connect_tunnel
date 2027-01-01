# FN Tunnel 网关 · 飞牛 fnOS 应用

本目录是 `fn-tunnel-gateway` 的 **飞牛 fnOS 应用（`.fpk`）工程**：把 [`../linux`](../linux) 网关封装为应用中心可安装的「FN Tunnel 网关」，由 fnOS 托管容器生命周期。`linux/` 目录仍是独立部署方式；两种方式**二选一**，不要同时运行（都占用 `18081` 与容器名 `fn-tunnel-gateway`）。

- 应用名/容器名：`fn-tunnel-gateway`；显示名：FN Tunnel 网关
- 应用版本：**`1.0.10`**（1.0.1 修复网络审核意见；1.0.2 更新应用说明；1.0.3 安全整改；1.0.4 双监听 + host 网络 + 对外端口；1.0.5 恢复飞牛应用「打开」入口（统一网关）；**1.0.10 修复经统一网关提交首次设置时 Origin/Host 端口差异导致的来源误拒**）
- 镜像：官方 `node:20-alpine`；平台：`all`（本次真机仅 x86_64）
- 端口：**18081 仅绑定 NAS 本机 `127.0.0.1:18081`**（首次设置/管理，本机或 SSH 隧道），不对外提供隧道；对外网关端口由首次设置页选择（1024–65535，非 18081），设置后以 `0.0.0.0:<port>` 提供 `/wisp/` 隧道
- 应用入口：`desktop_uidir=ui`、`desktop_applaunchname=fn-tunnel-gateway.main`、`service_port=0`、`checkport=false`；`app/ui/config` 定义飞牛**统一网关**入口（`gatewayPrefix=/app/fn-tunnel-gateway`、`gatewaySocket=app.sock`、`type=iframe`、`url=/app/fn-tunnel-gateway/`、`allUsers=false`、`control.accessPerm=readonly`）。点击应用中心/桌面的「打开」经 fnOS 登录校验后转发到 `/var/apps/fn-tunnel-gateway/target/app.sock`（容器内 `/target/app.sock`），显示首次设置/锁定页。**没有 Docker 快捷访问 18081 或固定隧道端口**；客户端仍手工填写对外网关端口入口
- 容器网络：**`network_mode: host`**（回环管理 + 运行时选择的外部端口无法用固定 `ports` 实现；不创建 bridge/子网）。容器非 root、`read_only: true`、`cap_drop: ALL`、`no-new-privileges`、tmpfs `/tmp`，无 Docker Socket/`privileged`
- 配置：共享目录 `fn-tunnel-gateway/config/config.json`（真机 `<存储卷>/@appshare/fn-tunnel-gateway/config/config.json`，`/var/apps/fn-tunnel-gateway/shares/config` 为软链）；首次安装从模板生成（644、无密钥），首次设置后权限 600
- 安全默认：`devices=[]`、`allowed_targets=[]`、`allow_unsafe_targets=false`、`gateway.port=0`；无默认/公开示例令牌；首次启动 `/readyz=503 setup_required`、无外部监听；设置独立密钥（≥16 位、拒绝公开示例值）、对外网关端口与显式目标/端口后立即生效并锁定；忘记或修改密钥/端口只能卸载重装应用（1.0.4 起卸载钩子删除 `config.json`）
- 已知限制：飞牛默认 `AllowTcpForwarding no`（标准 `ssh -L` 被拒），仓库提供 `tools/ssh-management-tunnel.mjs`；真实管理员从飞牛界面点击「打开」的可视化交互未自动化验证（后端 Socket 路由全流程已真机验证）；FN Connect/路由器映射所选外部端口需自行配置，未实测公网可达；ARM 未真机；应用商店 1.0.10 复审结果未出

完整安装步骤见 [`../docs/FNOS_APP_INSTALL.md`](../docs/FNOS_APP_INSTALL.md)。

## 工作原理

1. `scripts/build-fpk.mjs` 先运行 `scripts/sync-gateway.mjs`，把 `../linux` 运行时代码（`src/`、`web/`、`package.json`、`package-lock.json`、`config/config.example.json`）及 `ws` 依赖同步到 `app/gateway/`（生成目录，已 gitignore；不修改 `linux/`）。
2. `fnpack` 校验并生成 `.fpk`：
   - `manifest`：`checkport=false`、`ctl_stop=true`、`disable_authorization_path=true`、`desktop_uidir=ui`、`desktop_applaunchname=fn-tunnel-gateway.main`、`service_port=0`（统一网关入口，不是 TCP 端口）
   - `app/ui/config` + `images/icon_64.png`、`icon_256.png`：应用中心/桌面入口；`config/resource`：`docker-project` + `data-share` `fn-tunnel-gateway/config`
   - `cmd/`：生命周期脚本；`uninstall_init`/`uninstall_callback` 清除 `config.json`；`main` 仅用 `docker inspect` 判断容器状态
   - `app/docker/docker-compose.yaml`：host 网络、`gateway` 只读挂到 `/app`、配置读写挂到 `/app/config`、`${TRIM_APPDEST}` 挂到 `/target:rw`（仅用于创建 `app.sock`），`gateway`/`docker`/`ui`/`config` 再以只读子挂载覆盖，保持打包文件不可写；环境变量 `FN_GATEWAY_SOCKET=/target/app.sock`、`FN_GATEWAY_PREFIX=/app/fn-tunnel-gateway`
   - 入口 `runtime/fnos-entrypoint.sh` 在配置缺失时种子 `config.json`、校验 JSON，再 `exec node /app/src/server.js --config /app/config/config.json`
3. 网关进程监听两套 TCP：`127.0.0.1:18081`（管理）和首次设置成功后的 `0.0.0.0:<gateway.port>`（仅 `/wisp/` 隧道，其他 HTTP 404）。另按 `FN_GATEWAY_SOCKET` 在 Unix Socket 上提供同一管理页/API，供 fnOS 统一网关转发；示例页改为相对路径（`setup.js`、`api/setup`、`healthz`、`index.js`），同时兼容带/不带 `/app/fn-tunnel-gateway` 前缀的请求，入口 URL 无尾斜杠时 308 到 `/app/fn-tunnel-gateway/`。Socket 路径已存在且是旧 socket 时安全移除；属主应用包用户，权限 660；若创建失败只记录日志，TCP 管理口与隧道仍可用。
4. 首次设置页通过应用「打开」或本机/SSH 隧道打开；成功后 `config.json` 写入 `listen=127.0.0.1:18081`、`gateway.port`、`devices[{device_id:"dev-main",token}]`、显式 `allowed_targets`、`setup.completed=true`，权限 600，页面锁定；再次 POST 409；管理端口上的 WebSocket 升级一律 404。
5. 卸载清除共享 `config.json`；重装回到首次设置页。升级保留旧配置，但从 1.0.3 来的旧配置缺少 `gateway.port`，仍会进入首次设置补设对外端口。

## 目录结构

```text
fnos/
├── manifest                     应用元数据（含 desktop_*、service_port=0、checkport=false）
├── ICON.PNG / ICON_256.PNG      包图标
├── app/
│   ├── docker/docker-compose.yaml
│   ├── ui/config                统一网关入口；ui/images/icon_{64,256}.png
│   └── gateway/                 [生成] 同步的网关运行时 + 入口脚本；config/ 为空挂载点
├── cmd/                         main 与生命周期脚本（卸载清理 config.json）
├── config/privilege、resource   运行身份、docker-project、data-share
├── runtime/fnos-entrypoint.sh
├── scripts/                     sync-gateway / build-fpk / make-icons
├── test/fpk.test.mjs            manifest/入口/Compose/脚本/运行时 Socket/产物测试
├── wizard/.gitkeep
└── dist/                        [生成] .fpk 与签名资产副本
```

## 构建 `.fpk`

需要 Node.js ≥ 20 与官方 `fnpack` 1.3.4+（<https://developer.fnnas.com/docs/cli/fnpack/>；用 `FNPACK_BIN` 或 `PATH` 指定）。

```powershell
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'
node scripts/build-fpk.mjs            # 未签名调试包
node scripts/build-fpk.mjs --sign     # 已 fnpack cert import 后生成签名包
```

产物：`fnos/dist/fn-tunnel-gateway-<version>.fpk`（未签名）；本版本签名资产为 `fnos/dist/FNConnectTunnel-fnOS-1.0.10.fpk`：**120,616 字节**，SHA-256 `c056e2235bf01ba22d56b8cab36a554b17ca64f019fcc500330b065cf07cf77c`，RSA-SHA256 签名（`META-INF/signature.json`、`checksums.json`、`developer.crt`）。也可从 [Releases v1.2.10](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.10) 下载。签名/上架见官方[应用签名](https://developer.fnnas.com/docs/quick-started/app-signing/)与[上架应用](https://developer.fnnas.com/docs/quick-started/publish-application/)。

- 同步时优先 `npm ci --omit=dev --ignore-scripts` 装入 `ws`；仓库不可达时回退复制 `linux/node_modules`。
- 不要把私有 `config.json` 复制进 `fnos/`；同步只复制模板，测试断言包内无私有配置与公开示例令牌字面量。

## 测试

```powershell
cd fnos
$env:FNPACK_BIN = 'C:\tools\fnpack.exe'
npm test        # 17 项
```

覆盖：manifest（版本/来源/`service_port=0`/`checkport=false`/desktop 字段/desc 含免费隧道、速率、首次设置、点击「打开」进入首次设置页、飞牛统一网关、卸载重装、勿公网暴露、Windows/Android 下载页，且无公开示例令牌字面量）；`app/ui/config` 统一网关入口字段与图标；privilege/resource 最小化；Compose（容器名、host 网络、无 `ports`/`networks`/`trim-default`/bridge/subnet、安全约束、`/target:rw` + 子目录只读、`FN_GATEWAY_*` 环境变量）；9 个生命周期脚本 LF/shebang/`bash -n`；`sync-gateway` 字节一致性、空 `gateway/config` 挂载点、无私有配置、无公开示例令牌字面量；install/upgrade 配置保留与卸载钩子删除 `config.json`；入口脚本种子配置/复用旧配置/JSON 校验；**真实启动暂存网关并通过 Unix Socket（Windows 测试用命名管道）验证 `/app/fn-tunnel-gateway` → 308 `/app/fn-tunnel-gateway/`、首次设置页/相对 `setup.js`、POST `/app/fn-tunnel-gateway/api/setup`、错误 Origin 403、锁定页、再次 409、重启/立即监听外部端口**；`fnpack` 产物解包校验（含 `ui/config`、`ui/images/*`、全部 web 文件、无私有配置/无 `.DS_Store`、打包 manifest/compose）。需要 `bash`（WSL/Git Bash）与 `tar`；测试会写入 `app/gateway/` 与 `dist/`。

## 已验证范围与已知限制

构建机（Windows、Node 24、fnpack 1.3.4、WSL bash）：`fnpack --nosign`/`--sign` 成功（1.0.10 签名包 120,616 字节，`META-INF` 齐全）；`fnos` 17/17；`linux` 54/54（含统一网关 Socket 测试）；`tests/ssh-management-tunnel.test.mjs` 3/3；Windows 194/194、Android 94/94（已同步双监听集成夹具/客户端提示，未重建二进制）；解包检查无公开示例令牌/无真实令牌。

真机（fnOS 1.2.1202 x86_64，签名包 1.0.10）：
- 全新安装 `1.0.10 / running`、`Up (healthy)`、`network_mode=host`、非 root/只读/`cap_drop=ALL`；初始仅 `127.0.0.1:18081`，`readyz=503 setup_required`，模板 `gateway.port=0`、`devices=[]`、`allowed_targets=[]`；Windows 访问 NAS 18081 失败。
- `/var/apps/fn-tunnel-gateway/target/app.sock` 由容器创建（应用包用户、660），日志 `ui_socket.listen path=/target/app.sock prefix=/app/fn-tunnel-gateway`；`target/ui/config` 与 `app/ui` 包含统一网关入口。
- 经 Socket 实测 `/app/fn-tunnel-gateway` 308、`/app/fn-tunnel-gateway/` 首次设置页、相对 `setup.js`/`index.js`、`fetch('api/setup')`；错误 Origin POST 403；合法 POST `/app/fn-tunnel-gateway/api/setup`（旧 23 位密钥、旧三条 RFC1918 all 目标、对外端口 18082）200 并写入权限 600 配置、页面锁定、再次 409；`readyz=ready`、`127.0.0.1:18081` + `0.0.0.0:18082`。
- 重启容器后 Socket 与双监听恢复（`ui_socket.listen` + `server.listen` + `gateway.listen`），Socket 上锁定页仍可用；Windows 访问 NAS 18081 不可达、18082 可达（HTTP 404）；WS 正确密钥 `STATE READY`、错误/公开示例令牌 403、管理口 WS 404；配置密钥/ACL 与旧配置一致。
- 卸载 1.0.4/1.0.10：`config.json` 被钩子删除、应用/容器/监听消失；重装 1.0.10 回到首次设置态并重建 Socket。
- **尚未真机验证**：真实管理员登录后在飞牛界面点击「打开」的可视化交互与首次设置浏览器提交（后端 Socket 路由全流程已验证；验证后已重置为首次设置状态，现在点击「打开」应显示首次设置表单）；应用中心图形界面覆盖升级与商店 1.0.10 复审；FN Connect/路由器把所选对外端口映射到公网；ARM；Windows/Android 真机端到端（客户端旧二进制自动发现 18081 不适用，仍需手工入口/密钥）。
- 1.0.4 阶段经 SSH helper + 真实无头 Chrome 的首次设置流程仍作为历史验证记录保留在 [v1.2.4 说明](https://github.com/qxkbwl/FN_Connect_tunnel/releases/tag/v1.2.4)；1.0.10 未重复该浏览器流程，改以 Socket 路线验证。

安装包/测试文件已清理；当前 NAS 运行 1.0.10 并重置为**首次设置状态**（`readyz=503 setup_required`、仅 `127.0.0.1:18081`、Socket 上显示首次设置页）；旧配置 (旧密钥/三条 RFC1918 all 目标/对外端口 18082) 仅在 root 级临时备份中保留供按需恢复。完整操作见 [`../docs/FNOS_APP_INSTALL.md`](../docs/FNOS_APP_INSTALL.md)。
