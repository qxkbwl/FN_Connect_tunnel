# FN Connect Tunnel · Windows 客户端

Node.js 隧道客户端核心 + 本地控制页(默认浏览器打开,不使用 Electron,不引入 Chromium 运行时)。
它主动连接 Linux 网关的 `/wisp/`,把本地 SOCKS5 与本地端口映射的目标封成隧道流。

线上协议见 [`../docs/PROTOCOL.md`](../docs/PROTOCOL.md)(二进制帧,大端整数),与 Linux 端保持字节兼容。

## 组成

```
windows/
  src/
    main.js         入口:装配 client / SOCKS5 / 端口映射 / 控制页
    tunnelClient.js WSS 连接、状态机、重连、多流、序号有序交付
    socks5.js       本地 SOCKS5 服务(CONNECT / UDP ASSOCIATE)
    portForward.js  回环端口映射(如 13389 -> 3389)
    streamBridge.js 本地 socket 与隧道流之间的半关闭桥接
    tun.js          TUN 虚拟网卡(hev-socks5-tunnel + Wintun,仅白名单网段)
    loginBridge.js  WebView2 登录桥:启动原生助手、一次性 nonce、DPAPI 令牌
    protocol.js     消息编解码(与 Linux 端一致)
    config.js       配置加载
    logger.js       结构化 JSON 日志(令牌/设备号脱敏)
    ui/server.js    本地控制页 HTTP 服务
  native/WebViewLogin/Program.cs  WebView2 登录窗口(内嵌浏览器 + 受限消息桥)
  public/index.html 控制页
  scripts/          fetch-deps / build-native / build-installer
  installer/        Inno Setup 脚本
  config.example.json
  test/             node:test 单测与端到端集成测试
```

## 运行

需要 Node.js >= 20。

```powershell
cd windows
npm install
copy config.example.json config.json   # 编辑 entryUrl / portForwards,令牌用环境变量
$env:FN_TUNNEL_TOKEN = "<设备令牌>"
node src/main.js --config config.json
```

也可以直接双击 `start.bat`(会读取同目录的 `config.json`)。

打开 <http://127.0.0.1:18090/> 查看状态、连接/断开。

### 配置字段

| 字段 | 说明 |
| --- | --- |
| `entryUrl` | 网关 WebSocket 基地址,如 `wss://<应用域名>` |
| `path` | WebSocket 路径,默认 `/wisp/` |
| `insecure` | 仅开发用:跳过 TLS 证书校验(默认 `false`,生产禁止) |
| `deviceToken` | 设备令牌;也可用环境变量 `FN_TUNNEL_TOKEN`(推荐) |
| `socks5.listen` | 本地 SOCKS5 监听,默认 `127.0.0.1:1080` |
| `portForwards[]` | `{ listen, target }`,仅监听回环 |
| `tun.enabled` | 启用虚拟网卡(需要管理员权限,且 `socks5` 必须启用) |
| `tun.name` | Wintun 网卡名,默认 `FNTunnel` |
| `tun.mtu` / `tun.ipv4` / `tun.ipv6` | 虚拟网卡参数,默认 `1500` / `198.18.0.1` / `fc00::1` |
| `tun.routes[]` | 路由进虚拟网卡的白名单网段(如 `192.168.1.0/24`),其余流量不受影响 |
| `controlUi.listen` | 控制页监听,默认 `127.0.0.1:18090` |
| `loginBridge.enabled` | 是否允许打开 WebView2 登录窗口,默认 `true` |
| `loginBridge.url` | 登录窗口打开的飞牛入口,默认取 `entryUrl` 的 https 源 |
| `loginBridge.approvedOrigin` | 唯一允许注入消息桥的 origin(精确匹配,不支持通配),默认同上 |
| `loginBridge.helper` | 原生助手路径,默认 `bin/WebViewLogin.exe` |
| `loginBridge.tokenFile` | DPAPI 加密令牌文件,默认 `%LOCALAPPDATA%\FNTunnel\device-token.bin` |
| `limits.*` | 连接超时、心跳间隔、UDP 数据报上限与空闲超时 |
| `logging.level` | `debug` `info` `warn` `error` |

## 虚拟网卡(TUN)

`tun.enabled = true` 时,客户端用 [hev-socks5-tunnel](https://github.com/heiher/hev-socks5-tunnel)(MIT)
创建 Wintun 虚拟网卡,并把 `tun.routes` 里的网段路由进去;网卡内的连接会被送进本地 SOCKS5,
因此网关的 ACL 依然逐连接生效。**必须以管理员身份运行**,且只应把需要走隧道的内网网段写进 `routes`,
避免把客户端自身的 WSS 连接也卷进隧道。

预编译二进制位于 `vendor/hev/`(来源与校验值见该目录的 `README.md`)。启动前会按固定 SHA-256
校验这两个文件,不匹配则拒绝运行。该校验只能发现篡改:生产环境必须保证 `vendor/hev/`
目录只对管理员可写,否则校验与启动之间仍存在竞态。

## 登录桥(WebView2)

控制页的「打开飞牛登录页」会通过原生助手 `bin/WebViewLogin.exe` 打开内嵌 WebView2 窗口:

1. 窗口加载 `loginBridge.url`(飞牛官方页面),用户在那里正常登录;飞牛页面**不会**被注入任何桥。
2. 导航到 `loginBridge.approvedOrigin`(精确匹配 scheme/host/port)且是顶层文档后,助手才注入一个只含
   `postToken()` / `ready()` 的桥对象。子 frame、其他 origin 的消息一律丢弃。
3. 用户在隧道页面提交设备令牌后,助手用 Windows DPAPI(当前用户)加密保存,并带一次性 nonce
   POST 到 `127.0.0.1` 控制服务;Node 端校验 nonce 与格式后更新客户端令牌并重连。
4. 助手不读取、不导出 Cookie,不暴露文件/Shell/进程等任何其他能力;令牌不写日志、不回显页面。

没有 WebView2 Runtime 时只有登录桥不可用,其余功能照常。

## 安装包

安装包用 Inno Setup 生成(按用户安装到 `%LOCALAPPDATA%\FNTunnel`,无需管理员;需要 TUN 时再以管理员启动):

```powershell
cd windows
powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1
# 产物:dist\FNConnectTunnel-Setup-<version>.exe
```

`fetch-deps.ps1` 从 NuGet 拉取固定版本的 WebView2 SDK 与 Inno Setup 编译器(写入 `vendor/`,已被 gitignore)。
安装包自带 `node.exe`、`ws`、`hev-socks5-tunnel`、`wintun.dll` 与登录助手,目标机不需要另装 Node.js。
静默安装可用于回归:`FNConnectTunnel-Setup-<version>.exe /VERYSILENT /SUPPRESSMSGBOXES /NORESTART /NOICONS /DIR=<临时目录>`。

## 测试

```powershell
cd windows
npm install
npm test
```

`test/integration.test.js` 会在进程内启动真实的 `../linux` 网关与一个回显 TCP 服务,
验证 `SOCKS5 -> Windows 客户端 -> WS -> Linux 网关 -> TCP 回显` 整条链路,
并验证 ACL 之外的目标被拒绝;UDP 用例验证 UDP ASSOCIATE 的地址头与数据报边界。
`test/loginBridge.test.js` 覆盖 nonce 一次性校验、令牌格式、DPAPI 读取与助手生命周期。

## 已实现 / 未实现

- 已实现:SOCKS5 CONNECT、SOCKS5 UDP ASSOCIATE、回环端口映射、多流、自动重连(指数退避)、状态机、结构化日志、本地控制页、TUN 虚拟网卡。
- 已实现(流控与可用性):按网关 CREDIT 配额发送,出站有界队列(`limits.streamQueueBytes`)并对本地 socket 施加背压;入站 socket 写满时暂停/恢复 WS 读取;心跳 pong 超时与睡眠唤醒检测后立即重连;单个监听端口被占用时其余组件继续运行,失败原因显示在控制页。
- 已实现(UDP):SOCKS5 UDP ASSOCIATE 中继,TUN 内 UDP 流量经 hev-socks5-tunnel(`udp: 'udp'`)同样走该路径;
  数据报整体发送、永不拆分,超出网关信用额度时等待而非截断;空闲关联超时回收。

> 登录授权:控制页可打开飞牛登录页,登录成功后由内置 WebView2 登录桥回传设备令牌。
> 设备令牌也可由管理员在网关上配置后、通过配置或环境变量提供给客户端。
