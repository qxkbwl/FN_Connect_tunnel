# FN Connect 三端 HTTPS 隧道与虚拟组网技术设计 V1.0

> **历史设计稿说明（2027-01 更新）：** 本文保留 2026-12 的初始设计记录。自 **应用 1.0.4 / v1.2.4** 起，`18081` 仅绑定 NAS 本机用于首次设置/管理，不再作为对外隧道入口；对外网关端口由首次设置页选择并在 `0.0.0.0` 监听，飞牛应用改为 host 网络、无固定 `service_port`/桌面入口。当前架构与部署请以根 [`README.md`](../README.md)、[`ARCHITECTURE.md`](ARCHITECTURE.md)、[`DEPLOYMENT.md`](DEPLOYMENT.md) 与 [`FNOS_APP_INSTALL.md`](FNOS_APP_INSTALL.md) 为准（本文中 `0.0.0.0:18081` 对外监听与 Docker 端口映射描述已过时）。

**日期：2026-12-22（北京时间）**  
**状态：开发设计稿 / 待验证可行性关卡**  
**范围：Android 客户端、Windows 客户端、Linux 服务端，且仅三个产品端。**

---

## 0. 设计结论与已知限制

本项目将用户授权的 FN Connect 第三方应用 HTTPS 通道用于访问本人管理的 Linux/NAS 后方内网 TCP 服务；UDP 与虚拟网卡作为分阶段验收目标。Android、Windows 均是主动连接方，Linux 永远是被动隧道接收方，只在收到合规请求后主动向目标内网服务建立连接。

优先复用 **Wisp-js + Flutter InAppWebView + hev-socks5-tunnel**。三个端的用户交付物分别是一个 Android APK、一个 Windows 安装包、一个 Linux Docker 镜像/容器。组件随端集成，不要求另外安装 Clash、Tailscale、FRP、VPS、自研中继或独立管理端。FN Connect 是既有外部基础设施，不是要开发的第四端。

### 0.1 已有实测证据

| 实测项目 | 结果 | 可得结论 |
|---|---|---|
| 内网 ws:// 服务回显 | 成功 | 测试服务本身正常 |
| 飞牛已登录浏览器 wss:// 握手及文本回显 | 成功 | 授权浏览器能够建立双向 WebSocket |
| 65,536 字节二进制帧回显 | 返回 65,536 字节 | 已证实该长度的数据帧往返，尚未校验逐字节散列 |
| 每 10 秒发送文本 | 多次正常回显 | 已证实短时间持续传输；未完成 30 分钟验收 |
| 未登录浏览器访问应用域名 | 无权限 | 应用入口需要授权 |
| 独立 curl 未认证、携带 entry-token 的请求 | 均返回 HTTP 403 | 不能认定仅 Cookie 可供独立客户端认证 |
| Android/Windows 内置浏览器、实际 TCP/UDP 转发 | 未测试 | 必须在开发第一阶段证明 |

测试时还须核对飞牛显示的连接模式；单凭 HTTPS 域名与回显，不能证明所有测试都经过中继，而非直连。FN Connect 官方未明确公开面向通用组网隧道的支持承诺，先确认使用范围及授权方式。不得绕过服务的访问控制，不得修改飞牛内部组件，不得提取、伪造或散发登录凭据，也不得降低证书校验标准。

## 1. 项目边界与需求

### 1.1 三端职责

| 端 | 连接方向 | 用户侧职责 | 不承担的职责 |
|---|---|---|---|
| Android | 主动连接 Linux 应用入口 | 登录授权、内网分流、发起 TCP/UDP、状态显示 | 不接受来自其他端的主动内网连接 |
| Windows | 主动连接 Linux 应用入口 | 登录授权、本地端口映射、虚拟网卡、内网分流 | 不接受来自其他端的主动内网连接 |
| Linux | 被动接收外部 HTTPS/WS | 认证、策略校验、解复用、按请求连接 LAN 服务、回传响应 | 不主动拨号 Android/Windows，不向公网发布任意 LAN 端口 |

无需 Android 与 Windows 之间互联。Linux 可以通过客户端已建立的连接返回数据，但不允许未经客户端请求开辟反向转发通道。客户端可以同时访问 Linux 上及 Linux 可达的内网设备。

### 1.2 功能优先级

- P0：正常网页登录、已授权会话 WSS、单 TCP 端口、本地监听回环地址、授权与目标限制、错误反馈。
- P1：多 TCP 流、多客户端、本地 SOCKS5、虚拟网卡与指定网段路由、自动重连、会话失效提示。
- P2：UDP、DNS 策略、网络切换、长期后台保活、性能调优、设备撤销与审计、安装升级。
- 不在本版范围：全网匿名代理、远端主动访问客户端、广播/组播/L2、跨客户端组网、反向端口开放、透明保留原客户端源 IP。

### 1.3 术语

TUN 是三层虚拟网卡；SOCKS5 是本地代理接口；Wisp 是逻辑面的多 stream 传输协议；WSS 是外层 WebSocket/TLS 通道。项目提供代理式内网访问，不是完整 WireGuard/Tailscale 式双向 IP 组网。Linux 的目标服务通常看到的是 Linux 网关或容器的源 IP，而非客户端 TUN IP。

## 2. 总体架构

```mermaid
flowchart TD
  subgraph A[Android APK]
    A1[应用流量 / VpnService TUN]
    A2[tun2socks + 内置本地 SOCKS5]
    A3[Flutter / WebView / Wisp 客户端]
    A1 --> A2 --> A3
  end
  subgraph W[Windows 安装包]
    W1[应用流量 / Wintun TUN]
    W2[tun2socks + 内置本地 SOCKS5]
    W3[Flutter / WebView2 / Wisp 客户端]
    W1 --> W2 --> W3
  end
  A3 -->|主动 WSS| R[既有 FN Connect HTTPS 入口]
  W3 -->|主动 WSS| R
  R -->|HTTP WebSocket 代理| L[Linux 单一 Docker 服务]
  L -->|认证 + ACL + Wisp 解复用| D[TCP / UDP 目标连接]
  D --> N[用户授权的 LAN 主机及端口]
```

回包沿原连接返回。Windows 与 Android 分别维护各自会话，不共享设备密钥、浏览器 Profile 或 stream 状态。Linux 服务端同时处理两个或更多获授权的客户端。内网路由器无需开放新的公网端口；既有 FN Connect 应用发布能力仍需正常配置。

### 2.1 示例拓扑（本文件所有地址为示例，部署按实际替换）

| 项目 | 示例 |
|---|---|
| 目标内网 | 192.168.1.0/24 |
| NAS / Linux 目标 | 192.168.1.10 |
| 隧道 Linux HTTP 监听 | 18081（避开既有回显测试 18080） |
| 外部应用入口 | https://<飞牛实际生成的应用域名>/ |
| WebSocket 路径 | /wisp/ |
| 内置 SOCKS5 | 127.0.0.1:1080（冲突时可配置） |
| Windows 测试本地映射 | 127.0.0.1:13389 → 192.168.1.10:3389（仅目标确实开放时） |

同一外部 HTTPS 入口承载多个不同目标 IP/端口，不用按远端目标增加 FN Connect 应用端口。

## 3. 开源复用选型

| 组件 | 选择与复用范围 | 注意事项 |
|---|---|---|
| [Wisp protocol](https://github.com/MercuryWorkshop/wisp-protocol) | TCP/UDP 多路复用协议，优先对接 V2 | V2 的认证扩展是否被实际选定实现支持必须验证；版本不一致不能假定兼容 |
| [wisp-js](https://github.com/MercuryWorkshop/wisp-js) | WebView 内浏览器 JS 客户端及 Linux Node.js 服务端 | 原项目默认不允许私网目标；仅对管理员批准的 IP/网段/端口启用，并实施更严格的服务端校验 |
| [Flutter InAppWebView](https://github.com/pichillilorenzo/flutter_inappwebview) | Windows、Android 共用 UI、内置浏览器及页面消息桥 | 只对专用隧道页面开放受限桥；确认实际 Windows/Android 插件 API 和二进制通道支持 |
| [hev-socks5-tunnel](https://github.com/heiher/hev-socks5-tunnel) | Windows Wintun / Android TUN → 本地 SOCKS5 | Windows 打包对应架构 Wintun，Android 编译 JNI/NDK；路由、VPN 权限和生命周期仍需集成 |
| [Wintun](https://www.wintun.net/) | Windows TUN 驱动 | 仅采用官方分发与兼容架构，审查再分发条款 |
| [websockify](https://github.com/novnc/websockify) | P0 单目标 TCP 转发备选 | 不等同于多目标 Wisp，不提供完整 UDP 组网 |
| [Hiddify](https://github.com/hiddify/hiddify-app) | 可参考跨平台 VPN 生命周期、设置与报错模式 | 不作为用户额外安装软件；禁止直接复制其界面，复用代码需遵守许可 |

选择：Linux 使用 Node.js 运行 Wisp 服务端，不再强行要求 Go 重写成熟协议。两客户端建议共享 Flutter 页面、本地代理核心及桥接层；平台特有权限、网卡和生命周期通过原生插件实现。若 Flutter 二进制桥性能不足，仅调整桥接实现（原生 WebView 消息通道/批量传输），不新增产品端。

开源合规：固定已审核版本、锁定依赖与镜像 digest，生成 SBOM 和许可证清单；wisp-js 仓库当前声明 LGPL-3.0-or-later，hev-socks5-tunnel 声明 MIT。Flutter 插件、Wintun 等以采用版本许可证为准，按实际链接/分发方式履行义务。禁止仅根据本表推定可任意再分发。

## 4. 连接和授权流程（最重要的可行性关卡）

### 4.1 正常授权，不复制 token

1. 客户端用户输入真实 FN Connect 设备入口与已注册隧道应用 URL，客户端严格校验证书及域名。
2. 在内置 WebView 中打开飞牛官方页面，用户本人完成账号密码、2FA、访问码等正常验证（如启用）。
3. 用户沿飞牛页面授权并打开自己管理的隧道应用。保持同一 WebView/Profile；不截取飞牛密码，不读取或导出 HttpOnly Cookie，不将登录资料放入日志或第三方服务。
4. 加载 Linux 服务端提供的专用隧道页面，确认页面 origin 与预配置应用域名完全一致。
5. 在该页面使用标准浏览器 WebSocket API/Wisp 客户端建立 WSS，由浏览器自行管理合法会话。没有授权或 403 时停在 AUTH_REQUIRED；不得通过伪造 Header、重放会话或调用未公开接口规避拒绝。
6. 进行独立的本应用设备授权。Linux 校验设备身份和允许目标范围，授权通过后才建立 Wisp 会话。
7. 首次健康检查及 TCP 测试成功后才启动监听与虚拟网卡。

若内置浏览器被官方登录系统拒绝，停止本路线的生产部署，联系飞牛获取受支持的 OAuth 或独立授权方式；不能把已登录 Chrome 的成功等同于 WebView 的成功。官方 AI Agent 授权接口的存在并不意味着其 token 可以用于任意第三方应用。

### 4.2 双重认证设计

- FN Connect：只负责飞牛入口的正常授权，服务端不能把可伪造的 HTTP 请求头当成用户身份。
- 自建网关：由管理员为每个设备授予最小权限，首版采用本机管理员配置设备专属凭据与短期授权会话。只通过正式 HTTPS 页面/受支持安全通道完成应用自身登录；原生端持久密钥存 Windows 安全凭据存储或 Android Keystore 等机制；不在普通配置明文、URL、日志中保存秘密。
- 客户端发起 WSS 前，网关必须已建立自身授权会话或支持经审计的认证扩展；实际采用哪一种由 P0 验证决定，不能仅假定 Wisp V2 指定版本所有认证能力都已实现。
- 建议网关会话默认短期有效（例如 30 分钟，待验证），支持撤销。撤销时关闭设备现有连接并拒绝新的连接。续期失败须触发重新授权提示，不自动尝试绕过。
- 只接受受支持的可信应用入口；Linux 服务在 LAN 上也必须执行相同自身认证。

### 4.3 原生 ↔ WebView 安全桥

桥接接口仅注册在管理员明确批准的隧道应用 origin 上，校验主 frame，禁止通配任意域名；飞牛登录页不注入代理桥。跳转到其他 origin、页面关闭、渲染进程崩溃时立即禁用桥和清除运行态队列。只暴露数据传输和 stream 控制接口，不暴露任意文件、Shell、进程、账号或系统权限 API。WebView 页面资产本地构建并随 Linux 发布，禁止从第三方 CDN 动态加载未审核脚本。

## 5. TCP 数据链路

以 Windows 访问内网 SSH 192.168.1.10:22 为例：

1. SSH 应用发起连接；网段规则命中 TUN，tun2socks 转给本地 SOCKS5。
2. SOCKS5 CONNECT 提取目标地址与端口，查客户端策略（只允许选择的家用内网）。
3. 代理桥请求 Wisp 创建 TCP stream，Linux 校验设备权限、目标 IP/端口、资源限额。
4. Linux 拨号目标 TCP；只有目标建立成功后才返回本地 SOCKS5 成功。不允许先报成功再静默丢包。
5. 双向数据经 stream 传输；Linux 不解释业务协议数据。
6. 目标关闭或任一方向故障时映射错误并释放 stream、目标 socket 和队列。

协议要求：复用 Wisp 官方定义和成熟实现，不另造线上帧格式。逻辑 stream 标识不与操作系统 FD 混用。每次重连创建新会话；旧 stream 不自动回放数据，避免重复执行命令。TCP 半关闭语义必须专项实测；若上游协议/实现无法无损表达，则在版本说明标出，必要时选择兼容补充实现；不得声称完全透明 TCP。

### 5.1 多流、流控与桥接消息（仅本地 DTO）

本地 Native ↔ JS 的内部接口可定义如下，不是 Wisp 网络协议：

| 消息 | 字段 | 处理 |
|---|---|---|
| OPEN | requestId, streamId, transport, host, port | 发起一条经授权的流 |
| OPEN_RESULT | streamId, ok, reason | 成功/拒绝/超时 |
| DATA | streamId, seq, bytes | 二进制分块与有序交付 |
| CREDIT | streamId, bytes | 本地桥接流量额度及背压 |
| FIN / CLOSE | streamId, reason | 释放对应连接 |
| STATE | state, errorCode | 网络及认证状态 |
| METRICS | txBytes, rxBytes, activeStreams | 可观察性，不含负载 |

优先使用 ArrayBuffer 等二进制消息；如实际插件只能 JSON，P0 可用 Base64 验证（体积约多 1/3，CPU/内存成本增加），性能阶段更换或批处理。初始建议：每片 16–64 KiB、每 stream 队列 256 KiB、全设备队列 8 MiB，达到上限暂停上游读取；限额为可调初值，需实测。不同 stream 独立队列，控制消息优先。共享 WSS 在 TCP 层存在队头阻塞，不承诺低延迟或 UDP 的原生时序。

## 6. UDP、DNS、虚拟网卡与分流

UDP 属 P2：Wisp 支持 UDP 的具体版本和实现必须双方匹配。本地 SOCKS5 UDP ASSOCIATE、datagram 边界、源/目标关联、超时回收、最大允许长度必须逐项验收。在接收端确认真实 UDP socket 收发，不能仅凭二进制 WebSocket 回显推断 UDP 已支持。UDP-over-WSS 仍受外层 TCP 重传影响，不能保证语音/游戏抖动要求。默认 UDP 超时 60 秒（建议值），禁止无界排队和不受控广播地址。

DNS：首版支持明确配置的 IP 目标，外网域名走系统 DNS，不拦截整个设备 DNS。若需要访问内网域名，配置指定内网 DNS 服务器及域后缀，DNS 流量仅通过授权网关；验证 UDP/TCP DNS、截断响应、解析超时和 IPv6 策略。源地址与解析结果均需符合服务端 ACL，禁止通过 DNS 重绑定绕过目标范围。

虚拟网卡仅安装白名单路由，例如 192.168.1.0/24。公网浏览器、办公流量、FN Connect 登录及隧道控制连接始终从真实网络出口建立，防止循环。两客户端不得默认接管 0.0.0.0/0。若当前 Wi-Fi 同样使用 192.168.1.0/24，显示网段冲突，允许本地映射模式，或经用户批准使用更精确的路由；不得误捕获当地设备。停止客户端应清理本应用添加的路由，不应删除其他 VPN 或用户原有规则。

本产品不实现真 IP 层 ping/广播，除非单独加入并证明能力。若 tun2socks 可本地模拟 ICMP，不得把模拟结果显示为远端主机可达证明。

## 7. Android 端

### 7.1 组成和权限

- 一个 Flutter APK，集成 InAppWebView、原生代理桥、hev-socks5-tunnel JNI、Android VpnService，不需要安装另一个 VPN 应用。
- 使用 Android 正式 VPN 授权对话框；无需 Root，不关闭 SELinux、防火墙或证书检查。
- VPN 配置仅添加授权网段。优先只捕获用户需要的应用；将自身隧道控制流量排除（例如相应 VPN 分流或 VpnService.protect，实际 WebView 连接所属进程需实测）。
- 使用符合目标 Android SDK 的前台 VPN 服务、持续通知、“连接/断开”入口。按系统要求管理前后台与省电策略。
- 手机一般只能同时启用一个活动 VPN，检测已有 VPN 后提示用户决定，不能偷偷中止其他 VPN。

### 7.2 页面

连接页：设备显示名、FN Connect 入口、已授权应用地址、登录授权状态、连接/断开、流量和在线时长。
路由设置：目标网段、可选应用范围、TCP/UDP 能力、冲突提示。
诊断页：HTTP 状态、WSS 握手、认证状态、真实目标检查、最近错误、导出脱敏日志。
安全页：设备授权状态、重新登录、撤销本地授权（与网关撤销配合）、退出。
最小版本不要求账号同步平台或独立云端。

### 7.3 Android 专项风险

WebView 在锁屏、切后台后可能被系统节流或杀掉；VPN 前台服务并不保证 WebView 渲染进程永久运行。必须实测前台 30 分钟、锁屏 30 分钟、Wi-Fi↔5G、系统回收及恢复。失败时先定位登录会话与页面生命周期，不通过隐藏后台自动化突破系统限制。若无法维持后台连接，P0 只交付明确的前台/端口测试能力，不宣称 Android VPN 可长期运行。

## 8. Windows 端

- 一个安装包以及随包签名的 native helper/服务（必要时），包含 Flutter UI、WebView2 运行时依赖检查、当地代理模块、tun2socks/Wintun。
- 普通 UI 进程使用当前用户独立浏览器 Profile；驱动/路由操作才请求必要的管理员权限，避免所有进程均以管理员运行。
- 可先实现回环 TCP 监听模式（例如 127.0.0.1:13389），再启用 TUN 分流。映射规则只在自身授权会话 READY 后监听。
- 默认不设置全局系统代理，不要求 Clash Verge；检测已运行 VPN、占用端口、网段冲突，提示用户手动选择或调整。本应用不修改 Clash 配置。
- 支持系统托盘、最小化、用户注销/睡眠恢复检测；关机或退出时关闭监听和本应用路由。驱动初始化失败应回退到经明确提示的端口模式，不无提示地影响系统联网。
- 卸载删除本应用持有的路由、服务及安装文件；针对用户凭据/Profile，按用户选择保留或清除，不改其他软件配置。

## 9. Linux 端（唯一服务端）

### 9.1 内部模块

在同一 Linux 镜像内运行：
- HTTP 应用入口：提供专用隧道页面、本应用健康状态。
- 设备认证及授权：设备注册、可撤销会话、目标 ACL。
- WSS 升级入口 /wisp/：在应用认证通过后交给 Wisp 协议栈。
- TCP/UDP 连接池及资源限制：按设备与目标控制。
- 日志/指标：结构化日志与必要统计。
- 管理：配置文件或同一服务的受限管理功能，首版 CLI/配置文件即可，不提供第四端。

Linux 只需一个 HTTP 监听端口；FN Connect 若在前端终止 TLS，容器只接收 HTTP/WS。必须确认中继到后端的链路保护程度；对外部无 TLS 的直接入口不得公开。敏感 TCP 业务使用 RDP/SSH/HTTPS 等自身可靠加密的协议；无业务层加密的流量若要承诺端到端机密性，应在发布前采用经过审计的成熟端到端安全传输方案并实测，当前 WSS 本身不能证明整个客户端→Linux 路径端到端加密。

### 9.2 Docker 部署（设计模板，不是已发布镜像）

```yaml
# compose.yaml，镜像名为未来本项目构建产物
services:
  gateway:
    image: fn-tunnel-gateway:1.0.0
    container_name: fn-tunnel-gateway
    ports:
      - "${NAS_LAN_IP}:18081:18081/tcp"
    volumes:
      - ./config:/app/config:ro
      - ./state:/app/state
    restart: unless-stopped
    read_only: true
    tmpfs:
      - /tmp
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    # 非 root UID 按实际镜像定义与目录权限配置
```

禁止 privileged、Docker socket 挂载、host PID、默认任意主机访问。容器需要能到达指定 LAN 目标，默认采用 bridge 网络；若 NAS/应用访问机制要求不同，在 P0 测试后只调整必要网络配置。不新增路由器公网端口映射。发布时采用构建锁定镜像 digest 和健康检查。Linux 本身不需要 TUN 或 CAP_NET_ADMIN，因为它只负责应用层拨号。

配置示例（项目自定义配置结构示意，不是 wisp-js 原生配置）：

```yaml
listen: "0.0.0.0:18081"
path: "/wisp/"
authorization:
  required: true
  deny_by_default: true
policy:
  allowed_targets:
    - ip: "192.168.1.10"
      tcp_ports: [22, 8080, 3389]
      udp_ports: []
  max_streams_per_device: 64
  max_streams_total: 256
  dial_timeout_sec: 10
logging:
  level: info
  payload: false
  redact_credentials: true
```

端口仅示例，按实际服务选择。设备 ACL 应按 IP/CIDR + 协议 + 端口精确判断，默认拒绝；校验 DNS 解析后的真实目标，阻止回环、链路本地、云元数据、广播/组播、非批准公网目标和未授权网关管理面。Wisp 的私网放行只是基础开关，不代替逐设备 ACL 与认证。

### 9.3 健康与错误接口（自定义）

| 路径 | 功能 | 权限 |
|---|---|---|
| GET / | 静态专用页面及应用登录入口 | 不泄露内网信息 |
| GET /healthz | 容器存活，不返回内部配置 | 限制内容 |
| GET /readyz | 依赖就绪 | 内部健康检查 |
| GET /wisp/ | WebSocket upgrade | 本应用已认证、设备授权、origin 校验 |
| 管理操作 | CLI/配置更新、设备撤销 | Linux 管理员 |

禁止跨域任意 origin，不能只凭 Origin 作为认证。限制速率、请求大小、连接数、资源使用。避免公开健康接口泄露目标拓扑或用户信息。

## 10. 生命周期、断线和错误处理

```mermaid
stateDiagram-v2
  [*] --> DISCONNECTED
  DISCONNECTED --> AUTH_REQUIRED: 用户连接
  AUTH_REQUIRED --> CONNECTING: 正常授权完成
  CONNECTING --> READY: WSS + 应用认证 + 健康检查通过
  CONNECTING --> AUTH_REQUIRED: 403或会话失效
  CONNECTING --> BACKOFF: 网络失败
  READY --> BACKOFF: 网络切换/断线
  READY --> AUTH_REQUIRED: 授权撤销/过期
  BACKOFF --> CONNECTING: 指数退避后重连
  BACKOFF --> DISCONNECTED: 用户取消
  READY --> DISCONNECTED: 用户断开
```

建议：连接超时 10 秒；心跳间隔 15–30 秒（实测是否可保活）；指数退避 1、2、4、8、16、30 秒封顶，加入随机抖动。403 等认证错误不要无限重试；要求用户重新授权。短期网络断开时，不把内网数据静默直连公网，也不自动重发已发送业务字节。断线后现有 TCP socket 明确关闭，应用自行重连；重新建立新 WSS 不代表原 TCP 恢复。退出清除队列、会话内密钥及本应用网络状态。

错误码：AUTH_REQUIRED、AUTH_DENIED、APP_ORIGIN_MISMATCH、CERT_INVALID、WSS_TIMEOUT、WSS_REJECTED、TARGET_DENIED、TARGET_REFUSED、DIAL_TIMEOUT、UDP_UNSUPPORTED、TUN_PERMISSION_DENIED、ROUTE_CONFLICT、PORT_IN_USE、BRIDGE_BACKPRESSURE。对用户显示可执行的修复建议；诊断里保留原始 HTTP 状态、平台错误和脱敏上下文。

## 11. 日志、性能与安全验收

两端客户端和 Linux 均输出结构化文件日志及开发终端日志。字段：timestamp、端、build/version、deviceId（脱敏）、connectionId、streamId、event、durationMs、tx/rx、errorCode、目标（按用户隐私选择脱敏）、连接模式（只有获得可靠证据时才标记）。禁止记录密码、Cookie、授权码、原始负载、完整认证 Header。日志轮转建议单文件 10 MiB、保留 7 份；仅由用户主动导出脱敏诊断。服务端记录 ACL 拒绝和资源用量，不记录个人通信内容。

性能目标是建立正确的基线，而非宣称满带宽：分别测试 LAN 直连、FN Connect 授权中继；记录 RTT P50/P95、吞吐、丢包/断流、CPU/RSS、WebView bridge 队列和同时连接数。FN Connect 套餐、线路和中继本身可能限速；WSS 多路复用对 UDP 有额外延迟。先用 1 MiB/10 MiB/100 MiB 合成随机数据，逐字节 SHA-256 对比；压力测试前确认使用范围、套餐流量和测试预算。

## 12. 研发阶段与交付关卡

| 阶段 | 内容 | 必须通过才能推进 |
|---|---|---|
| P0-A 认证原型 | Windows + Android 内置浏览器，正常授权打开专用页 | 两平台同 Profile WSS 正常；无认证与撤销后返回拒绝；核实中继模式和用途 |
| P0-B Linux 单流 | 单容器 WebSocket/Wisp 与本应用认证、私网 ACL | 从客户端通过授权入口访问一个指定内网 TCP 服务，数据完整 |
| P1-A 多流与 SOCKS | 本地 SOCKS5、Wisp 多流、回环端口 | 不同 IP/port 同时连接，拒绝未批准目标 |
| P1-B 双端 TUN | Android VpnService、Windows Wintun、分流 | 内网走网关、普通上网保持直连、无路由循环、退出恢复原网络 |
| P2 UDP/稳定性 | UDP、选定内网 DNS、漫游、超时、后台 | 双端 UDP 实测；锁屏、换网、失效、重连通过 |
| 发布 | 安装包、镜像、SBOM、文档、测试报告 | 全部必选测试有日志证据；遗留限制明示 |

P0 不通过则不得承诺三端完整虚拟组网，不把无认证 403 当作可跳过故障。可先发布仅能前台正常授权访问的原型，或等待厂商支持接口。其他独立组网方案不属于本项目三端设计的自动回退。

### 12.1 测试用例列表（待执行）

| ID | 测试 | 判定 |
|---|---|---|
| T01 | Windows WebView2 登录→WSS | 已授权 101/应用认证成功、回显正常 |
| T02 | Android WebView 登录→WSS | 同 T01 |
| T03 | 未授权浏览器/无设备授权 | 拒绝且无内网拨号 |
| T04 | 用户撤销设备授权 | 已有连接关闭，之后请求拒绝 |
| T05 | TLS 域名/证书异常 | 硬失败，不自动忽略 |
| T06 | 同一目标 TCP 读写 | 有效应用响应及字节一致 |
| T07 | 不同目标/端口并发（至少 32 流） | 无错串、无挂死、限额生效 |
| T08 | 两客户端并发 | 各自独立，撤销一端不影响另一端 |
| T09 | 未授权目标、DNS 重绑定及管理面 | 默认拒绝，无实际 socket 连接 |
| T10 | TCP 半关闭、RST、目标拒绝 | 正确映射，资源全部回收；不支持则明示范围 |
| T11 | Windows 本地监听 | 仅回环，远端访问不能使用该监听 |
| T12 | Android TUN、权限拒绝 | 权限拒绝不连接；批准后分流 |
| T13 | Windows TUN、驱动失败 | 正确分流；失败可安全恢复 |
| T14 | 网段冲突和已有 VPN | 明确警告，用户决定，不静默覆盖 |
| T15 | 普通互联网访问 | 不经过自建内网网关 |
| T16 | UDP DNS/UDP echo | 真实 datagram 往返及内容一致 |
| T17 | UDP 未授权/改包 | 拒绝或丢弃且不产生任意转发 |
| T18 | 64 KiB、10 MiB、100 MiB 合成数据 | SHA-256 一致，无持续队列增长 |
| T19 | 空闲与活跃 WSS 30 分钟及 24 小时 | 记录断线次数；心跳及自动恢复符合策略 |
| T20 | Android 锁屏、后台、系统回收 | 观察后台能力，恢复需符合系统权限 |
| T21 | Wi-Fi↔移动网络、Windows 休眠 | 客户端重新连接，不重复业务数据 |
| T22 | Linux 容器重启 | 客户端正常退避；重新建立新会话 |
| T23 | 流量限额、连接数限制 | 达限后可控拒绝，不耗尽资源 |
| T24 | 安装升级和卸载 | 三端均可独立部署/更新，路由清理正确 |
| T25 | 日志与凭据泄露扫描 | 不含 Cookie/密码/token/负载，导出脱敏 |
| T26 | 真实中继验证 | 飞牛连接状态及与内网直连的对照证据 |

TCP、UDP、认证、TUN、后台运行分别验收，不用某项成功替代另一项。

## 13. 建议代码目录、交付物和版本管理

```text
fnconnect-tunnel/
  android-windows-client/       # 共用 Flutter 源码
    lib/                        # 页面、会话、分流配置
    assets/                     # 自有图标与受审核资源
    android/                    # VpnService、JNI、权限、生命周期
    windows/                    # Wintun、路由、WebView2 桥
    native-core/                # 本地 SOCKS5 / stream bridge 共享逻辑
  linux-gateway/
    server/                     # HTTP、认证、ACL、Wisp adapter
    web/                        # 专用授权隧道页面 + JS 客户端 bundle
    Dockerfile
    compose.yaml
  tests/                        # 单元、集成、双端端到端测试
  docs/                         # 部署、配置、测试报告、许可证
```

开发仓库可以有多个模块，但发布始终只有三端：

1. Android：APK（有条件可提供签名发布包）。
2. Windows：安装包（内置依赖，驱动权限提示）。
3. Linux：Docker 镜像及 Compose、环境模板、管理员说明。

另随发布提供版本兼容矩阵、构建 SHA256、SBOM/许可证清单、脱敏测试报告以及升级回滚说明。这些是交付文档，不构成第四端。客户端和服务端协议版本明确协商；版本不兼容提示升级，禁止不安全降级。

## 14. 关键风险与决策

| 风险 | 影响 | 应对 |
|---|---|---|
| FN Connect 不支持或不允许此用途 | 方案不能生产上线 | P0 首先确认官方支持与正常授权；停止而非绕开访问控制 |
| WebView 登录不可用或后台被回收 | 双端不可持续连接 | 双端早期原型、Android 台前/后台区分与平台生命周期验收 |
| Cookie 不足、登录状态过期 | 无法独立重连 | 浏览器正常会话，由用户授权；不使用固定复制的飞牛 token |
| 网关成开放代理 | 内网资产暴露 | 双重认证、逐设备 ACL、限额、拒绝默认路由 |
| 中继 TLS 终止 | 业务明文可能被中间节点接触 | 使用业务协议自身加密；端到端安全传输单独验收 |
| JS bridge 复制/编码开销 | 吞吐和内存受限 | 二进制桥、背压、合成测试，必要时更换原生桥 |
| UDP-over-TCP 队头阻塞 | 实时业务体验较差 | 单测 RTT、抖动和损耗，明确适用边界 |
| 原客户端源 IP 不保留 | ACL 或业务审计差异 | 按网关源 IP 授权、应用自身认证、日志标注 |
| 家庭网段重叠 | 流量指向错误设备 | 首版冲突检测和本地端口映射备用 |

## 15. 参考资料与验证状态

以下为公开来源与设计依据，查阅日期 2026-12-22。项目实现须锁定版本并重新核对具体 API，不将参考资料的功能声明视为本系统实测结果。

1. 飞牛官方远程访问说明：https://help.fnnas.com/articles/v1/access/how-access
2. FN Connect 用户协议：https://fnnas.com/terms-of-fn-connect
3. 飞牛官方授权功能（范围为文档所列功能，不等同通用隧道授权）：https://help.fnnas.com/articles/v1/settings/authorize
4. 飞牛开放平台：https://developer.fnnas.com/
5. Wisp 协议：https://github.com/MercuryWorkshop/wisp-protocol
6. Wisp-js 客户端/服务端及筛选配置：https://github.com/MercuryWorkshop/wisp-js
7. InAppWebView 平台支持：https://inappwebview.dev/docs/webview/in-app-webview/
8. InAppWebView 消息通信：https://inappwebview.dev/docs/webview/javascript/communication/
9. hev-socks5-tunnel：https://github.com/heiher/hev-socks5-tunnel
10. Wintun：https://www.wintun.net/
11. Android WebView 安全消息桥：https://developer.android.com/develop/ui/views/layout/webapps/native-api-access-jsbridge
12. Websockify：https://github.com/novnc/websockify

**最终建议：** 先用共用 Flutter 内置浏览器与一个自建 Linux 专用测试页完成两个客户端的正常授权和真实 TCP 连接。此关卡成功后才集成 tun2socks 和 Wisp 多路复用能力；UDP 与长时间后台必须独立验收。开发目标始终为三端，不引入其他必装软件或新增公网中继。
