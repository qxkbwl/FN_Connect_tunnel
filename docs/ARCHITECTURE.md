# 架构与资源验收目标

## 技术选型（已确认）

| 端 | 技术 | 说明 |
|---|---|---|
| Windows | Node.js 客户端核心 + 本地控制页（默认浏览器打开） | 不使用 Electron，不引入完整 Chromium 运行时 |
| Android | Kotlin 原生（后续阶段） | Windows 端跑通后再实现 |
| Linux | 单个 Node.js 进程 | 唯一常驻服务端 |

## 必须遵守的优化约束

- Windows 使用轻量原生界面，不引入 Electron。
- WebView 仅用于登录；原生认证成功后关闭。
- Linux 只运行一个 Node.js 进程。
- Windows 与 Linux 共用同一套 Wisp/隧道协议实现（见 `PROTOCOL.md`）。
- 使用 Buffer 二进制传输，避免 Base64 与重复数据复制。
- 不使用数据库、Redis 或其他额外常驻服务。
- 虚拟网卡复用成熟开源组件（hev-socks5-tunnel / Wintun）。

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
