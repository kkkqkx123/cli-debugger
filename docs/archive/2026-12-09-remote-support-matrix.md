# 远程功能支持矩阵

日期：2026-12-09
位置：归档快照，用于界定远程调试与远程性能分析的覆盖边界。

## 调试域

| 协议 | 语言 | 远端接入 | 托管拉起 | 源码映射 | 结论 |
| --- | --- | --- | --- | --- | --- |
| jdwp | java/kotlin/scala | TCP host:port 直连 | daemon 支持 | 本地展示换算 | 纳入，已完整 |
| dlv | go | TCP host:port 直连 | daemon 支持 | 本地展示换算，下发替换规则 | 纳入，已完整 |
| py-debug/debugpy | python | DAP TCP host:port 直连 | daemon 支持 | 本地展示换算 | 纳入，需注明探测等待特例 |
| js-debug | js/ts | WebSocket CDP 直连 | daemon 支持 | 本地展示换算 | 纳入，需澄清端口语义 |
| dotnet | csharp/dotnet | DAP TCP host:port 直连 | 不支持，需外部适配器或自定义拉起命令 | 仅本地展示，不发往适配器 | 纳入，限定为附加指引 |
| ruby | ruby | DAP TCP host:port 直连 | 不支持，需外部适配器或自定义拉起命令 | 仅本地展示，不发往适配器 | 纳入，限定为附加指引 |
| php | php | DAP TCP host:port 直连 | 不支持，需外部适配器或自定义拉起命令 | 仅本地展示，不发往适配器 | 纳入，限定为附加指引 |
| lldb | c/cpp/rust/swift/objc | 仅本地桥接，忽略主机端口 | 本地桥接管理 | 不适用 | 跳过 |
| 通用 dap | 未注册 | 无独立入口 | 无 | 无 | 跳过 |

## 性能域

| 通道 | 适用运行时 | 远端原理 | 结论 |
| --- | --- | --- | --- |
| JMX 与 JFR 流 | jvm | HTTP 与 RMI 直读远端端点 | 纳入 |
| jstatd | jvm | RMI 注册表读远端计数器 | 纳入 |
| pprof HTTP | go/rust | 直接抓取远端 HTTP 端点 | 纳入 |
| CDP | js | 经远端 CDP 采样 | 纳入 |
| dotnet-monitor HTTP | dotnet | 经远端 HTTP 查询 | 纳入 |
| SSH 远端执行 | 全部 | 经系统 ssh 在目标机执行工具 | 纳入，作为本地工具的通用出口 |
| daemon 远端执行 | 全部 | 经目标机 daemon 执行工具 | 纳入，作为本地工具的通用出口 |
| 本地直调 perf/valgrind/bpftrace/py-spy/rbspy/pidstat | native/python/ruby/system | 依赖本地 pid 与特权 | 跳过直连远端，必须经 SSH 或 daemon |

## 跳过项

* 原生 lldb 远端服务、通用 DAP 远端拉起自动化。
* daemon 跨机网关监听、传输加密、隧道与跳板自动化。
* 容器编排与端口转发算子、断线重连与连接池。
