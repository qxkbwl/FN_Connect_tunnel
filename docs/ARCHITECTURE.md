# 架构与资源验收目标

## 技术选型（已确认）

| 端 | 技术 | 说明 |
|---|---|---|
| Windows | Node.js 客户端核心 + 本地控制页（默认浏览器打开） | 不使用 Electron，不引入完整 Chromium 运行时 |
| Android | Flutter + VpnService + hev-socks5-tunnel | 与 Windows 客户端共用隧道协议与配置模型 |
| Linux | 单个 Node.js 进程（首次设置/状态页 + WebSocket 隧道网关） | 唯一常驻服务端；同时可打包为飞牛 fnOS 应用（`fnos/`） |

## 必须遵守的优化约束

- Windows 使用轻量原生界面，不引入 Electron。
- WebView 仅用于登录；原生认证成功后关闭。
- Linux 只运行一个 Node.js 进程。
- Windows、Android 与 Linux 共用同一套 Wisp/隧道协议实现（见 `PROTOCOL.md`）。
- 使用 Buffer 二进制传输，避免 Base64 与重复数据复制。
- 不使用数据库、Redis 或其他额外常驻服务。
- 虚拟网卡复用成熟开源组件（hev-socks5-tunnel / Wintun）。
- 网关不提供任何默认/公开示例设备令牌（旧公开示例令牌被拒绝），首次启动通过管理页设置独立随机密钥、**对外网关端口**与显式允许访问的目标网段/端口；默认 `allowed_targets=[]` 拒绝全部内网目标，首次设置完成后页面锁定、`config.json` 权限 600。飞牛应用忘记/修改密钥或端口只能卸载重装（卸载会清除配置）；独立 Linux 部署通过删除 `config.json` 后重启重置。
- 网关采用双监听：管理端口固定 `127.0.0.1:18081`（仅本机/SSH 隧道，不提供隧道 WebSocket，升级请求一律 404）；对外网关端口由首次设置页在 1024–65535 中选择（不能为 18081），成功后绑定 `0.0.0.0:<port>`，仅提供 `/wisp/` 隧道，其余路径 404。管理页不通过 TCP 对外暴露；飞牛应用 1.0.10 另通过飞牛统一网关 `/app/fn-tunnel-gateway`（需 NAS 登录、仅管理员入口，经 Unix Socket `target/app.sock` 转发）提供同一管理页。对外端口通过设备密钥与显式 ACL 保护，并需通过防火墙/FN Connect/路由器/反向代理按需映射，公网使用 TLS 终止后的 `wss://`，不要将明文端口直接暴露公网。
- 飞牛 fnOS 应用与独立 Linux Compose 均使用 `network_mode: host`：管理口要绑定宿主机回环，对外端口在运行时才确定并直接绑定宿主机；Docker 固定 `ports` 无法支持该模型。host 模式不声明或创建项目专属 Docker bridge/子网，隧道也不使用固定 `service_port`（飞牛 manifest 的 `service_port=0` 仅用于统一网关应用入口，不是监听端口）；飞牛容器把 `${TRIM_APPDEST}` 根挂到 `/target:rw` 仅用于创建 `app.sock`，打包的 `gateway`/`docker`/`ui`/`config` 子目录再以只读挂载覆盖。容器仍为非 root、只读根目录、`cap_drop: ALL`、`no-new-privileges`。配置保存在应用数据共享目录/挂载目录；飞牛应用升级保留旧配置，但因缺少 `gateway.port` 会进入首次设置页补设对外端口；卸载由钩子删除配置。
- 飞牛默认 `sshd` 配置为 `AllowTcpForwarding no`，标准 `ssh -L` 会被拒绝；仓库提供 `tools/ssh-management-tunnel.mjs`，在本机 `127.0.0.1` 监听并通过 SSH 执行通道（远程 `nc 127.0.0.1 18081`）访问管理页，不修改 NAS 的 sshd 配置。

## 资源验收目标（建议值，非实测数据）

| 指标 | Windows | Linux |
|---|---|---|
| 空闲 CPU 占用 | < 1% | < 1% |
| 空闲内存 | < 100 MB | < 100 MB |
| 浏览器登录组件 | 按需启动 | 不需要 |
| 网络转发进程 | 单核心进程 | 单核心进程 |

## 说明

对家庭内网访问和低并发转发，FN Connect 中继的带宽与延迟通常比编程语言本身更影响体验，
因此不为了理论性能额外安装 .NET SDK，直接采用 Node.js 双端方案。
