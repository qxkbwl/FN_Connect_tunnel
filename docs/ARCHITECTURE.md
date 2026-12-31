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
- 网关不提供任何默认/公开示例设备令牌（旧公开示例令牌被拒绝），首次启动通过网页「首次安全设置」设置独立随机密钥与显式允许访问的目标网段/端口；默认 `allowed_targets=[]` 拒绝全部内网目标，首次设置完成后页面锁定、`config.json` 权限 600。
- 网关端口应仅通过 FN Connect/受控入口访问，不直接暴露公网；首次安全设置页和文档均给出明确风险提示。
- 飞牛 fnOS 应用仅复用系统默认网络 `trim-default`（external），不创建自定义 Docker bridge 或额外占用网段；配置保存在应用数据共享目录，升级/换版本不重新生成。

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
