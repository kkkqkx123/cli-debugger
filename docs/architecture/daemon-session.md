# Daemon 会话指南

默认模式为无状态直连，每条命令独立运行。启用 daemon 后，会话与事件缓冲托管在常驻进程中，跨命令持久存在，`await` 语义跨进程生效。

## 文件分工

`src/daemon/` 下：`server.ts` 拥有会话并对外提供服务，`client.ts` 发起 IPC 请求，`protocol.ts` 定义请求响应结构、协议版本、命令表与调用白名单，`remoteProtocol.ts` 把 daemon 客户端包装成 `DebugProtocol` 实现，`backend.ts` 承载服务端会话逻辑，`eventBuffer.ts` 按会话缓冲事件，`launch.ts` 构建与管理被调试目标进程，`autostart.ts` 负责按需拉起 daemon，`standalone.ts` 提供独立运行形态。`src/session/manager.ts` 的 `SessionManager` 管理多会话与活动线程帧状态，`src/ipc/` 提供长度前缀 JSON 传输。

## 调用约束

远程调用采用方法白名单，未列入白名单的方法会被拒绝。请求响应携带协议版本，版本不一致时报版本错位，应先停止旧 daemon 再重启。等待停下事件只消费调用之后的新事件，调用方预算约束后端预算，可选消费历史事件。

## 目标拉起

`LaunchSpec` 描述拉起规格，`buildLaunchSpec` 按协议生成，`ManagedTarget` 管理目标进程生命周期，`launchTarget` 执行拉起并可用 `waitForPort` 等待端口就绪。本地拉起要求回环地址，远端目标一律附加，进程号附加仅本地可用。输出采集覆盖 DAP 适配器会话的协议输出事件与 daemon 托管拉起会话的目标标准输出，不支持的会话明确返回不支持。

## 运维约定

socket 路径、token 文件、日志目录、空闲退出与自动拉起的默认值和权限要求见 `docs/guides/deployment.md`，实现细节以 `server.ts`、`autostart.ts` 与传输层为准。
