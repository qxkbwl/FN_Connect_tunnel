# 隧道内部协议（本项目自定义，跑在 WSS 之上）

本协议是客户端（Windows/Android）与网关（Linux）之间、以及本地 SOCKS5 与客户端核心之间的
内部约定。它不是 Wisp 官方线上格式；在真正接入 Wisp V2 之前，先用这份最小可验证协议
把「HTTPS/WS 隧道 → 指定内网 TCP」的整条链路跑通（对应设计文档 P0-B）。

## 1. 传输层

- 外层：WebSocket over TLS（`wss://`）或明文 `ws://`（仅本机测试）。
- 路径：默认 `/wisp/`。
- 帧：全部为 **二进制帧**（binary）。一帧 = 一个消息，帧内第一个字节是类型。

## 2. 消息编码

所有消息：`[type:1][payload...]`。多字节整数一律**大端**。

| type | 名称 | payload |
|---|---|---|
| 0x01 | OPEN | `requestId:uint32` `transport:uint8`(0=TCP, 1=UDP) `port:uint16` `hostLen:uint8` `host:utf8` |
| 0x02 | OPEN_RESULT | `requestId:uint32` `ok:uint8` `reasonLen:uint16` `reason:utf8` |
| 0x03 | DATA | `streamId:uint32` `seq:uint32` `bytes`(余下全部) |
| 0x04 | CREDIT | `streamId:uint32` `bytes:uint32` |
| 0x05 | FIN | `streamId:uint32` |
| 0x06 | CLOSE | `streamId:uint32` `reasonLen:uint16` `reason:utf8` |
| 0x07 | STATE | `stateCode:uint8` `errLen:uint16` `err:utf8` |
| 0x08 | METRICS | `txBytes:uint64` `rxBytes:uint64` `activeStreams:uint32` |

约定：
- 客户端发 `OPEN`，携带 `requestId`；服务端回 `OPEN_RESULT`，其中 `streamId = requestId`
  （简化：requestId 即 streamId 的分配键，服务端成功后在后续 DATA 里使用该 streamId）。
- `DATA` 的 `seq` 从 0 递增，接收方按序交付；乱序丢弃并记日志。
- `FIN` 表示本方向半关闭；`CLOSE` 表示整条流释放。
- `STATE` 的 `stateCode`：0=READY 1=AUTH_REQUIRED 2=AUTH_DENIED 3=BACKOFF 4=ERROR。

## 3. 认证（P0）

- 网关开启认证时，客户端在 `wss://host/wisp/?token=<deviceToken>` 携带设备令牌，
  或在首帧发送 `Authorization`。
- 网关按设备令牌查 ACL：允许的目标 IP/CIDR + 端口。默认拒绝。
- 凭证不进 URL 日志；网关日志只记脱敏 deviceId。

## 4. 本地 SOCKS5 接口（客户端内部）

- 监听 `127.0.0.1:1080`（可配置）。
- CONNECT（TCP）与 UDP ASSOCIATE 均已支持。
- CONNECT 成功后，把目标 `host:port` 封成 `OPEN` 发到网关；网关拨号成功才回 SOCKS5 成功。
- UDP ASSOCIATE 先以 `transport=1`、空 `host`/`port=0` 打开一条关联流（网关按 UDP 端口 ACL 逐目标校验）。
  中继收到的每个数据报去掉 3 字节 SOCKS5 头（RSV/RSV/FRAG，FRAG 必须为 0），
  在 `DATA` 负载里前置地址头 `[atyp][addr][port]`（atyp 1=IPv4 3=域名 4=IPv6），一个数据报一个 `DATA`，绝不拆分。
  网关回包同样带地址头；客户端回给应用时补回 `[0,0,0]` 前缀。单个数据报上限 65507 字节。

## 5. 错误码

`AUTH_REQUIRED AUTH_DENIED APP_ORIGIN_MISMATCH CERT_INVALID WSS_TIMEOUT WSS_REJECTED
TARGET_DENIED TARGET_REFUSED DIAL_TIMEOUT TRANSPORT_UNSUPPORTED PORT_IN_USE BRIDGE_BACKPRESSURE`
