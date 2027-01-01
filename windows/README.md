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
    forwarders.js   统一管理 SOCKS5 与端口映射的启停/重载
    lanGuard.js     内网检测:网关入口同网段或分流路由与本机网段重叠
    tun.js          TUN 虚拟网卡(hev-socks5-tunnel + Wintun,仅白名单网段)
    loginBridge.js  WebView2 登录桥:启动原生助手、一次性 nonce、DPAPI 令牌与 Cookie
    protocol.js     消息编解码(与 Linux 端一致)
    config.js       配置加载
    logger.js       结构化 JSON 日志(令牌/设备号脱敏)
    ui/server.js    本地控制页 HTTP 服务
  native/WebViewLogin/Program.cs  WebView2 登录窗口(内嵌浏览器 + 受限消息桥)
  native/TunHost/Program.cs       FNTunnelTun 常驻服务(提权创建 Wintun 网卡与路由)
  native/Launcher/Program.cs      FNTunnel.exe 托盘启动器(后台驻留;浏览器管理;开机自启/退出)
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
copy config.example.json config.json   # 编辑 entryUrl / portForwards;deviceToken 留待填写访问密钥
# 也可用环境变量覆盖:$env:FN_TUNNEL_TOKEN = "<访问密钥/设备令牌>"
node src/main.js --config config.json
```

也可以直接双击 `start.bat`(会读取同目录的 `config.json`)。

打开 <http://127.0.0.1:18090/>。控制页顶部有菜单展开/收起按钮，左侧为可折叠/展开的侧栏菜单，顺序为
「状态」「FN Connect 登录」「网关连接」「代理与转发」「新手教程」。状态与登录状态均为紧凑徽标显示；
所有文本输入、开关、路由与端口映射修改都会在短暂防抖或操作后自动保存并生效，没有逐页保存按钮。
登录窗口正常结束后控制页会自动调用 `/api/connect` 连接网关并跳到「状态」页（登录完成后的自动连接同样
受内网检测约束，会被拦截）。

### 配置字段

| 字段 | 说明 |
| --- | --- |
| `entryUrl` | 网关 WebSocket 基地址,如 `ws://<NAS 地址>:<对外端口>`（1.0.10 首次设置页选择）或 `wss://<入口域名>`（FN Connect/反代映射） |
| `path` | WebSocket 路径,默认 `/wisp/` |
| `insecure` | 仅开发用:跳过 TLS 证书校验(默认 `false`,生产禁止) |
| `deviceToken` | 设备令牌,默认留空。飞牛应用/网关 1.0.10 首次启动后在 NAS 本机或 SSH 隧道中打开 `http://127.0.0.1:18081/` 完成首次设置,并填写对外网关端口与密钥;把该密钥填入客户端「设备令牌」。每台网关、每个设备使用独立随机密钥,旧公开示例令牌已被网关拒绝。忘记或修改密钥/端口只能卸载重装网关应用(独立 Linux 部署删除配置后重启)。也可用环境变量 `FN_TUNNEL_TOKEN` 覆盖 |
| `socks5.listen` | 本地 SOCKS5 监听,默认 `127.0.0.1:1080` |
| `portForwards[]` | `{ listen, target }`,仅监听回环 |
| `tun.enabled` | 是否启用虚拟网卡功能,默认 `false`。为 `false` 时不初始化 TUN 服务、不执行自动启动,控制页明确显示「已禁用」并隐藏可操作开关;设为 `true` 并重启客户端后才显示开关 |
| `tun.mode` | `host`(默认,由常驻 Windows 服务 `FNTunnelTun` 启动,首次显式开启会弹出一次 UAC)或 `direct`(进程内直接启动,客户端须以管理员身份运行) |
| `tun.autoStart` | 应用启动时是否尝试自动启动虚拟网卡,默认 `false`。仅 `tun.enabled=true`、`socks5` 在监听且通过内网检测时生效;不会自动连接隧道网关,也不会弹 UAC:`host` 模式要求服务已安装、版本匹配且指向当前安装目录,`direct` 模式要求客户端已具备管理员权限。不满足时保持关闭,仍需用开关显式启动 |
| `tun.name` | Wintun 网卡名,默认 `FNTunnel` |
| `tun.mtu` / `tun.ipv4` / `tun.ipv6` | 虚拟网卡参数,默认 `1500` / `198.51.100.1` / `fc00::1` |
| `tun.routes[]` | 路由进虚拟网卡的白名单网段(如 `192.168.1.0/24`),其余流量不受影响 |
| `controlUi.listen` | 控制页监听,默认 `127.0.0.1:18090` |
| `loginBridge.enabled` | 是否允许打开 WebView2 登录窗口,默认 `true` |
| `loginBridge.url` | 登录窗口打开的飞牛入口,默认启动时取 `entryUrl` 的 https 源;之后保持不变,不随自动发现的 `entryUrl` 改写 |
| `loginBridge.approvedOrigin` | 唯一允许注入消息桥的 origin(精确匹配,不支持通配),默认同上;登录页地址变更时随之更新,自动发现的 `entryUrl` 不会改写 |
| `loginBridge.helper` | 原生助手路径,默认 `bin/WebViewLogin.exe` |
| `loginBridge.tokenFile` | DPAPI 加密令牌文件,默认 `%LOCALAPPDATA%\FNTunnel\device-token.bin` |
| `loginBridge.cookieFile` | DPAPI 加密登录 Cookie 文件,默认 `%LOCALAPPDATA%\FNTunnel\session-cookies.bin` |
| `limits.*` | 连接超时、心跳间隔、UDP 数据报上限与空闲超时 |
| `logging.level` | `debug` `info` `warn` `error` |

## 虚拟网卡(TUN)

「状态」页的大号「虚拟网卡开关」同时控制隧道网关与虚拟网卡:开启时自动连接隧道网关并启动虚拟网卡,
关闭时自动停止虚拟网卡并断开隧道网关。不再提供单独的连接/断开隧道网关按钮;应用启动时默认不自动连接隧道网关、
也不自动启动虚拟网卡(`tun.autoStart` 默认 `false`),均由该开关触发。`tun.enabled=false` 时不会创建 TUN 服务,
控制页会明确显示「已禁用」而不是一个看起来可点击的开关,配置写回也只更新 `tun.routes`,不会改写 `enabled`/`autoStart`。

若显式设置 `tun.autoStart=true`,应用启动时只会在 `tun.enabled=true`、SOCKS5 已监听且通过内网检测时尝试启动虚拟网卡。
它不会自动连接隧道网关,也不会弹出 UAC:host 模式要求 `FNTunnelTun` 服务已安装、版本匹配且映像路径指向当前安装目录;
direct 模式要求客户端进程已有管理员权限,否则保持空闲。若自动启动只启动了虚拟网卡而网关尚未连接,开关显示「待连接」,
点击后只连接网关并保持/确保虚拟网卡运行;未安装服务或任何安全条件不满足时不会自动安装或提权,仍需首次显式点击开关。

虚拟网卡用 [hev-socks5-tunnel](https://github.com/heiher/hev-socks5-tunnel)(MIT)
创建 Wintun 虚拟网卡,并把 `tun.routes` 里的网段路由进去;网卡内的连接会被送进本地 SOCKS5,
因此网关的 ACL 依然逐连接生效。只应把需要走隧道的内网网段写进 `routes`,避免把客户端自身的
WSS 连接也卷进隧道。

首次开启虚拟网卡时会弹出一次 UAC 确认,由提权脚本安装并启动常驻 Windows 服务 `FNTunnelTun`
(`TunHost.exe`),之后开关虚拟网卡不再提权;客户端通过本机回环端口 `127.0.0.1:18091` 和每用户令牌
驱动该服务。仅升级/重装后服务版本过期或服务映像仍指向旧目录、或点击卸载时才需要再次管理员权限。

服务命令行绑定的是绝对路径:安装版从 `%LOCALAPPDATA%\FNTunnel` 启动时使用
`%LOCALAPPDATA%\FNTunnel\bin\TunHost.exe` 和 `%LOCALAPPDATA%\FNTunnel\vendor\hev`(自定义安装目录则使用实际安装根目录);
源码目录运行 `node src\main.js` 时仍使用源码目录下的 `bin`/`vendor`。如果本机服务仍是旧源码目录或旧安装目录的路径,
启动时的自动启动会检测到路径不匹配并跳过(不弹 UAC);首次显式点击开关时提权脚本会按当前安装目录重建服务并绑定当前安装文件。
卸载脚本按服务名删除 `FNTunnelTun`,不依赖旧路径,因此旧源码路径安装的服务也能正常卸载。

**内网检测**:客户端检测到网关入口位于当前局域网同一网段,或 `tun.routes` 与本机任一局域网网段重叠时,
会拒绝启动隧道并提示固定文案「已经在内网，不能启动隧道服务」(可带括号详情);登录完成后的自动连接
同样会被拦截,不能绕过。检测逻辑位于 `lanGuard.js`,与 Android 端的 `network.dart` 保持一致。

预编译二进制位于 `vendor/hev/`(来源与校验值见该目录的 `README.md`)。启动前会按固定 SHA-256
校验这两个文件,不匹配则拒绝运行。该校验只能发现篡改:生产环境必须保证 `vendor/hev/`
目录只对管理员可写,否则校验与启动之间仍存在竞态。

## 登录桥(WebView2)

控制页的「打开飞牛登录页」会通过原生助手 `bin/WebViewLogin.exe` 打开内嵌 WebView2 窗口:

1. 窗口加载 `loginBridge.url`(飞牛官方页面),用户在那里正常登录;飞牛页面**不会**被注入任何桥。
2. 登录成功后,助手自动打开飞牛 Docker 中的 `fn-tunnel-gateway` 容器,通过「快捷访问」捕获网关地址,
   经 loopback `/api/login/entry`(带启动 nonce)让 Node 端按登录域名校验并推导 `entryUrl`
   (HTTPS 入口转为 `wss://`),自动回填到「网关连接」→「隧道入口」并写入 `config.json` 自动保存生效;
   **1.0.10 网关的 18081 仅 NAS 本机管理、没有 Docker 快捷访问（`service_port=0` 只用于飞牛统一网关的应用「打开」页，不是隧道端口），因此这条自动发现链路在 1.0.10 上不可用**；请打开「网关连接」→「隧道入口」手工填写首次设置页选择的对外网关端口入口（如 `ws://<NAS 地址>:18082` 或你映射的 `wss://` 入口）并保存，旧版网关仍可用自动发现。
   随后访问隧道入口 origin 采集 Cookie 并自动关闭登录窗口。`loginBridge.url` 与
   `loginBridge.approvedOrigin` 保持不变。容器名必须保持
   `fn-tunnel-gateway`(不要 `docker rename` 或修改 compose 的 `container_name`),否则自动识别网关服务会失败。
3. 导航到 `loginBridge.approvedOrigin`(精确匹配 scheme/host/port)且是顶层文档后,助手才注入一个只含
   `postToken()` / `ready()` 的桥对象。子 frame、其他 origin 的消息一律丢弃。
4. 用户在隧道页面提交设备令牌后,助手用 Windows DPAPI(当前用户)加密保存,并带一次性 nonce
   POST 到 `127.0.0.1` 控制服务;Node 端校验 nonce 与格式后更新客户端令牌并重连。
5. 窗口关闭时,助手抓取本次访问过的所有 origin 的完整 Cookie 罐(含 domain/path/Secure/HttpOnly/
   SameSite/过期时间),通过 `save-cookies` 用 DPAPI 加密保存到 `loginBridge.cookieFile`
   (默认 `%LOCALAPPDATA%\FNTunnel\session-cookies.bin`);Node 端用 `read-cookies` 解密后在重连及
   下次启动时应用到 WebSocket 握手。保存与发送时会优先保留父域 Cookie,并按名称去重、丢弃同名
   host-only 旧副本;下次打开登录窗口或跳转隧道入口前,还会清理 WebView2 profile 中残留的同名
   host-only Cookie,避免边缘节点收到陈旧 Cookie 而返回 403。下次打开登录窗口时,助手会在首次导航
   **之前**把 DPAPI 中保存的 Cookie 恢复进 WebView2(包括会话 Cookie),因此已登录状态下再次打开
   飞牛登录页不会重新要求访问码。旧版扁平 Cookie 文件仍可读取并兼容合并。助手只读写这些 DPAPI
   文件,不暴露文件/Shell/进程等任何其他能力;令牌不写日志、不回显页面。
6. 登录完成窗口自动关闭后,控制页会自动调用 `/api/connect` 连接网关并跳到「状态」页;该页紧凑显示
   隧道网关连接状态、上行/下行/活动流、登录状态徽标与「登录设置」入口。虚拟网卡由大号「虚拟网卡开关」
   控制:开启时自动连接隧道网关并启动虚拟网卡,关闭时自动停止虚拟网卡并断开隧道网关。若检测到已在内网,
   登录后的自动连接会被内网检测拦截并提示「已经在内网，不能启动隧道服务」。若握手收到 403(`AUTH_REQUIRED`),
   客户端停在 `AUTH_REQUIRED`,提示核对设备令牌或重新登录;不会自动改用内置令牌,也不会自动写回 `config.json` 或覆盖 DPAPI 令牌文件。

没有 WebView2 Runtime 时只有登录桥不可用,其余功能照常。

## 安装包

安装包用 Inno Setup 生成(按用户安装到 `%LOCALAPPDATA%\FNTunnel`,无需管理员;首次开启虚拟网卡时再弹出一次 UAC 安装常驻服务 `FNTunnelTun`,之后不再提权):

```powershell
cd windows
powershell -ExecutionPolicy Bypass -File scripts\build-installer.ps1
# 产物:dist\FNConnectTunnel-Setup-<version>.exe
```

`fetch-deps.ps1` 从 NuGet 拉取固定版本的 WebView2 SDK 与 Inno Setup 编译器(写入 `vendor/`,已被 gitignore)。
安装包自带 `node.exe`、`ws`、`hev-socks5-tunnel`、`wintun.dll`、`FNTunnel.exe` 托盘启动器、`TunHost.exe` 与登录助手,目标机不需要另装 Node.js。

安装后从开始菜单或桌面快捷方式启动的是 `bin\FNTunnel.exe` 托盘程序(无控制台黑窗),客户端在后台运行并在通知区域显示图标:双击图标或右键「打开管理页面」用默认浏览器打开 `http://127.0.0.1:18090/`,配置与管理都在网页完成;右键菜单可切换「开机自动启动」和「退出」。关闭浏览器页面不会停止客户端,只有托盘「退出」才会结束 node 进程树。开机自启写入当前用户 `HKCU\Software\Microsoft\Windows\CurrentVersion\Run` 的 `FNTunnel` 值(数据为 `"<安装目录>\bin\FNTunnel.exe" --minimized`),无需管理员;安装向导的「Start with Windows」任务首次默认勾选,升级时不会强行覆盖在托盘里改过的选择。也可用命令行 `FNTunnel.exe --autostart-on` / `--autostart-off` 写删该 Run 值,或 `--selftest` 做启动-等端口-停止冒烟。旧版安装包若在 Run 里写过直接启动 `node.exe ... main.js` 的自启项,托盘首次运行会自动迁移为 `FNTunnel.exe --minimized`。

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
- 已实现(流控与可用性):出站按网关 CREDIT 逐流窗口发送,有界队列(`limits.streamQueueBytes`)并对本地 socket 施加背压,队列在额度下清空前不发 FIN;入站只在本地 socket 接受(写成功或 drain)后批量归还 CREDIT,不再暂停整条 WS;OPEN 超时发 CLOSE 让网关取消拨号;心跳容忍丢失一次 pong(连续两次缺失才重连),睡眠唤醒检测后立即重连;单个监听端口被占用时其余组件继续运行,失败原因显示在控制页。
- 已实现(UDP):SOCKS5 UDP ASSOCIATE 中继,TUN 内 UDP 流量经 hev-socks5-tunnel(`udp: 'udp'`)同样走该路径;
  数据报整体发送、永不拆分,超出网关信用额度时等待而非截断;空闲关联超时回收。

> 登录:控制页「FN Connect 登录」页可打开飞牛登录页,登录成功后由内置 WebView2 登录桥尝试自动发现并回填网关入口、保存登录 Cookie 与回传设备令牌。**1.0.10 网关没有 18081 快捷访问入口**，自动发现不适用，请在「网关连接」→「隧道入口」手工填写对外网关端口入口；旧版网关仍可自动发现。
> 设备令牌请使用首次设置页（NAS 本机或 SSH 隧道打开 `http://127.0.0.1:18081/`）生成/设置的访问密钥;旧公开示例令牌已被网关拒绝。也可通过配置或环境变量提供给客户端。
