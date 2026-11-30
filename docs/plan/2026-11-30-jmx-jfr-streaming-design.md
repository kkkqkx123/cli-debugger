# 纯 JMX RMI 直读 JFR 流设计方案

- 日期：2026-11-30
- 状态：已实施（2026-11-30 验证通过）
- 实施注记：传输层复用 JDK 自带 JMX/RMI 栈（单文件 helper 经 `java` 调起），未在 Node 中手写 JRMP/序列化——T0 证明 MXBean 签名含 TabularData/CompositeData 开放类型，手写子集误解析风险高于复用已验证实现；可靠性优先于“纯 Node”形式（见 §6 风险缓解）。模块文件名与职责划分仍按 §4.1 落地。
- 范围：远程 JVM 在无本机 Attach、无 daemon、无 jstatd 条件下的 JFR 事件直读
- 关联文档：`docs/perf/roadmap.md`（§6.5 Phase 3.5）、`docs/perf/design.md`（§4.1/§4.10）、`docs/perf/api-design.md`（§3.11/§4.8）、`docs/plan` 本次不改动既有实现
- 前置事实：`jstatd` RMI 路径已实现并有真机 e2e（`tests/e2e/scenarios/perf/remote.test.ts`）；`compose/gc-analysis.ts` 对 `service:jmx:` 形 URL 目前返回指引性错误（需要 JMX 客户端），本方案即填补该分支

---

## 1. 背景与来源

Phase 3.5 要求"远程 JVM（无本机 Attach）可产出 JFR 报告"。当前已落地的三条远程路径各有不可覆盖的场景：

1. **jstatd 路径**（已实现）：依赖目标主机运行 `jstatd` 守护进程，只能读 GC 计数器，读不到 JFR 事件；
2. **daemon `perfRun` 路径**（已实现）：要求目标主机上运行本项目 daemon，纯运维/客户现场往往不允许新增常驻进程；
3. **Go pprof / Node CDP 路径**（已实现）：仅适用于 Go/Node 运行时，与 JVM 无关。

剩余空白是：目标 JVM 只开了 JMX 端口（最常见的生产配置：`-Dcom.sun.management.jmxremote.port=...`），分析机与其三无——无 Attach、无 daemon、无 jstatd——时，如何把 JFR 事件流读回来。JDK 14+ 在 `jdk.management.jfr:type=FlightRecorder` 上暴露了飞行记录仪 MXBean，`openStream`/`readStream` 即为官方预留的流式读取通道；本方案用纯 Node 实现其所需的最小 RMI 子集。

## 2. 问题清单

| #   | 级别 | 问题                                           | 说明                                                                                                                                                                                                                  |
| --- | ---- | ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| F1  | P0   | 无 JMX RMI 线路协议实现                        | JMX Remote API 跑在 RMI（JRMP）之上：握手魔数、RMI 调用帧、Java 序列化字节流。项目依赖表（`ws`/`zod`/`commander`）中无可用库；部署环境无外网，不能新增 npm 依赖，只能手写最小子集                                     |
| F2  | P0   | 需走 Registry→RMIServer→RMIConnection 三段握手 | 先连 RMI Registry 做 `lookup("jmxrmi")` 拿 `RMIServer` stub，再 `newConnection` 拿带 connectionId 的 `RMIConnection` stub，后续所有 MXBean 调用都经它转发；stub 内含 endpoint 重定向，防火墙/NAT 下可能指向不可达地址 |
| F3  | P0   | DGC 租约                                       | RMI stub 受分布式 GC 管理，默认租约约 10 分钟；长于租约的流必须续租（dirty），否则连接中途失效                                                                                                                        |
| F4  | P1   | Java 序列化子集边界                            | 写方向需 String/long/Map/String[]；读方向需 byte[]、`RecordingInfo` 复合结构与异常映射。遇到子集外类型必须 fail-closed（报明确错误），不能静默误解析                                                                  |
| F5  | P1   | MXBean 操作序列与参数语义待实证                | `newRecording→setPredefinedConfiguration→startRecording→openStream→轮询 readStream→closeStream→stop→closeRecording`；`openStream` 的选项键、`RecordingInfo` 复合字段布局需对目标 JDK 实测确认（见 T0 spike）          |
| F6  | P1   | 认证与传输安全                                 | 生产 JMX 常带 `jmx.remote.credentials`；默认 RMI 为明文。Phase A 只做口令认证，明文风险必须文档化并给出加固指引（TLS 收敛为 Phase B）                                                                                 |
| F7  | P2   | 大块传输的流量控制                             | `readStream` chunk 大小、总上限复用既有 `maxOutputBytes`；组装后的 `.jfr` 复用既有 `printJfrFile` 解析，不新增解析器                                                                                                  |
| F8  | P2   | 执行位置语义                                   | JMX 流的发起方是"谁能连上 JMX 端口的那台主机"（通常是 CLI 本机），daemon 不参与（daemon 面临完全相同的 RMI 问题，转给它无意义）。需文档化可达性矩阵，避免用户误以为 `--daemon` 能解决 JMX 连通性                      |

## 3. 设计决策

| #   | 决策                                                                                             | 理由                                                                                              |
| --- | ------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| D1  | 纯 Node 手写 JRMP 最小子集，不引入新依赖                                                         | 离线部署约束（见 AGENTS.md）；且 RMI 通用客户端库在 Node 生态本就缺失                             |
| D2  | 只暴露 FlightRecorderMXBean 操作白名单，不提供通用 MBean 调用入口                                | 误用抵抗优先于灵活性（项目优先级）；通用 `invoke` 只作为内部函数存在，不导出                      |
| D3  | 未知 stub/未知序列化类型一律 fail-closed，映射为带修复指引的 `PerfError`                         | 避免静默误解析污染诊断结论；每个失败都指向可用替代（jstatd / 目标主机 daemon）                    |
| D4  | 录制启动时不带固定 duration                                                                      | 与本地 `captureJfr` 同一教训：带 duration 的录制会自动终结导致无法继续 dump，流必须开"无期限"录制 |
| D5  | 两阶段交付：Phase A 只读流（本方案范围）；TLS、JDK helper 子进程兜底列为 Phase B 且为显式 opt-in | 未经证实的子集先做 spike（T0），不提前写 fallback；静默降级会掩盖问题（AGENTS.md）                |
| D6  | 口令只从环境变量/CLI 传入，永不落配置文件、不进日志与报告                                        | `security.ts` 的脱敏与审计规则向凭据扩展                                                          |

## 4. 修改方案

### 4.1 新增模块（新能力按职责拆分，不建 v2 模块）

- `src/perf/jmx/serialization.ts`：Java 序列化读写真子集（写：String/long/Map/String[]；读：byte[]/复合结构/异常）。对外只暴露"编码一次调用参数""解码一次调用结果"两个动作，内部字节细节不泄漏。
- `src/perf/jmx/transport.ts`：TCP 建连 + JRMP 握手 + RMI 调用/应答成帧 + 超时。超时语义与既有 `CommandRunOptions.timeout` 对齐。
- `src/perf/jmx/registry.ts`：RMI Registry `lookup("jmxrmi")`，返回服务端点引用；重定向地址不可达时直接报 `perf.jmx_unreachable` 并附防火墙排查指引。
- `src/perf/jmx/connection.ts`：`newConnection`（带口令）→ connectionId 管理；`invoke` 封装（仅 FlightRecorderMXBean 对象名）；DGC 续租循环（后台定时 dirty，周期小于服务端租约的一半）。
- `src/perf/jmx/flight-recorder.ts`：MXBean 操作序列编排 + `readStream` 轮询（空 chunk 即追平、继续轮询；非空 chunk 追加落盘）→ 输出组装好的 `.jfr` 文件路径。解析复用既有 `parsers/jfr.ts`，本模块不做事件语义解析。

### 4.2 存量模块接线（均为加法）

- `src/perf/remote.ts`：新增连接选项类型（地址、端口、口令来源、超时、chunk 上限）；`describeRemoteTarget` 中 `service:jmx:` 分支的指引从"需要 JMX 客户端"更新为真实能力描述；新增 `jfr-streaming` 通道的判定（有 JMX 端点 + JDK 14+ 探测通过）。
- `src/perf/tools/jfr.ts`：新增远端采集函数（输入连接选项 + 时长/设置，输出与本地 `captureJfr` 同形的 `JfrSummary`），内部调用 4.1 的流模块，落盘后走既有 `printJfrFile`。
- `src/perf/api/jvm.ts`：`jfr()` / `jfrStream()` 增加远端分支（`target.remote && jmxEndpoint` 且非 jstatd 形时走 JMX 流；`JfrStreamOptions` 透传 `onSample`，轮询产出即回调，与本地流语义一致）。
- `src/perf/compose/jfr-analysis.ts`：把现有的"非 jstatd JMX 抛指引错误"分支替换为真实调用（`file` 优先于远端 target 的既有优先级保持不变）。
- `src/perf/security.ts`：开销等级表新增 `jmx-jfr-streaming`（低）；审计与脱敏规则覆盖口令字段；新增约定——凭据只允许来自环境变量与 CLI 参数。
- `src/perf/errors.ts`：新增三个 additive 错误码（`perf.jmx_unreachable` / `perf.jmx_auth_failed` / `perf.jmx_unsupported`），各带修复指引；不改动既有码。
- 配置与 CLI：`PerfConfigSchema` 新增连接地址/端口/超时字段（口令字段仅声明环境变量映射，不接受配置文件写入）；环境变量新增 `DEBUGGER_PERF_JMX_USER` / `DEBUGGER_PERF_JMX_PASSWORD`（复用 `config/loader.ts` 的 `loadPerfFromEnv` 模式）；CLI `dap perf jfr/gc` 的 `--jmx` 帮助更新为三形态（JMX URL / jstatd / 直连），新增 `--jmx-user` / `--jmx-password`（与全局 `--yes` 门禁正交：流为只读低开销，不触发破坏性门禁）。

### 4.3 可达性矩阵（写入用户文档）

| 发起方   | JMX 端口可达        | 生效路径                                                                                    |
| -------- | ------------------- | ------------------------------------------------------------------------------------------- |
| CLI 本机 | 是                  | 本方案（直读流）                                                                            |
| CLI 本机 | 否，daemon 主机可达 | 不适用——daemon 同样需要 RMI 能力；在目标主机跑 `dap perf` 或用 daemon `perfRun` 走本地 jcmd |
| 都不可达 | 否                  | 开 `jstatd`（GC）/ 在目标主机执行（全量），明确报错不静默                                   |

## 5. 任务拆解与验收标准

| #   | 任务                                                                                                                              | 验收                                                                                                                                                      |
| --- | --------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| T0  | Spike：对本地 JDK 17/21 抓包确认 `openStream` 选项键、`RecordingInfo` 复合布局、Registry 重定向行为；录制字节留作单测回放 fixture | 形成 spike 注记（选项键清单 + fixture 文件位置），阻塞 T1（已完成：见下方 T0 实施注记）                                                                 |
| T1  | `jmx/serialization.ts` + 回放单测                                                                                                 | 真实录制字节 round-trip；子集外类型抛 `perf.jmx_unsupported`                                                                                              |
| T2  | `jmx/transport.ts` + `registry.ts`                                                                                                | 对本地 Registry 的 lookup 成功；重定向不可达报 `perf.jmx_unreachable`（单测用本地 stub 端口模拟）                                                         |
| T3  | `jmx/connection.ts`（认证 + DGC）                                                                                                 | 正确口令建连成功；错误口令报 `perf.jmx_auth_failed`；长连接（>租约）不断                                                                                  |
| T4  | `jmx/flight-recorder.ts` + `tools/jfr.ts` 远端函数                                                                                | 本地 JVM 上"本地 jcmd 采集 vs 远端 JMX 流采集"事件计数一致（容差范围内）                                                                                  |
| T5  | `api/jvm.ts`、`jfr-analysis.ts`、`remote.ts`、`security.ts`、错误码、配置与 CLI 接线                                              | `dap perf jfr --jmx service:jmx:...` 对仅开 JMX 的 JVM 产出 `JfrSummary`；`gc --jmx service:jmx:...` 仍给 jstatd 指引（JMX 不提供计数器语义，属有意为之） |
| T6  | 凭据安全回归                                                                                                                      | 日志与报告全文 grep 不出现口令明文（单测断言 `redactValue` 与审计记录）；配置文件写入口令被拒绝或忽略并告警                                               |
| T7  | 全量验证                                                                                                                          | `typecheck`、`lint` 0 错误；新增单测 + 既有 `remote.test.ts` 全绿；`README.md` 远程矩阵段落更新                                                           |

### 后续项（不在本次范围）

1. TLS 包装的 JRMP（需自定义 RMI socket factory 语义对接）；
2. JDK helper 子进程显式 opt-in 兜底（仅当 T0 证明某主流 JDK 子集不可行时启动）；
3. JFR 流内实时解析（当前为 dump→`jfr print` 批解析，延迟约一个轮询周期）；
4. RMI multiplex 协议分支（仅实现 stream/single-op 两条常用分支）。

## T0 实施注记（JDK 21 实测，2026-11-30）

- `openStream` 在 RUNNING 录制上直接失败（Recording must be stopped before it can be read）；活流正解为 `cloneRecording(id, true)` 得 STOPPED 克隆后 `openStream(clone, {})` 轮询 `readStream`，空块即追平。`cloneRecording(id, false)` 仍为 RUNNING，不可读。`takeSnapshot` 同理可读。
- `openStream` 选项键实测为空映射即可；`readStream` 服务端分块约 50000 字节，null/空块终止。`RecordingOptions` 默认为 duration=0/disk=true；D4（无固定 duration）成立。
- MXBean 开放签名含 `TabularData`/`CompositeData`（如 `openStream(long, TabularData)`、`getRecordingOptions` 返回开放类型），纯 Node 手写需覆盖开放类型编解码，F4 风险成立，故传输复用 JDK helper。
- 回放 fixture：`src/perf/jmx/__tests__/fixtures/jmx-stream.jfr`（217077 字节，FLR0 魔数头，经 `jfr print` 可解析）。
- 认证：无凭据/错凭据报认证失败；readonly 角色调控制操作被拒绝，JFR 控制需 readwrite 角色。重定向：registry 与 RMI 置同端口（`jmxremote.rmi.port`）可达；未放行则报 `perf.jmx_unreachable`。

## 6. 风险与缓解

| 风险                                    | 影响                   | 缓解                                                                                                         |
| --------------------------------------- | ---------------------- | ------------------------------------------------------------------------------------------------------------ |
| 各 JDK 大版本 stub/序列化细节漂移       | 某版本连上但调用失败   | T0 覆盖 17/21，e2e 矩阵固化；未知结构 fail-closed 并报版本指引                                               |
| RMI 重定向到 ephemeral 端口被防火墙拦截 | 建连成功但后续调用超时 | Registry 阶段即探测重定向地址可达性，不可达早报 `perf.jmx_unreachable`；文档要求固定 `jmxremote.rmi.port`    |
| DGC 租约过期掐断长流                    | 长时间 streaming 中断  | 后台续租（周期 < 租约/2）+ 断线重连（新 connectionId + 新 stream，重连点位通过已落盘字节数对齐）             |
| 明文 RMI 传输口令与 JFR 数据            | 窃听                   | Phase A 文档化警告 + 推荐跳板机/专网；敏感生产环境指引改用目标主机本地执行；TLS 列为后续项                   |
| 大录制拖垮分析机磁盘/内存               | 资源耗尽               | chunk 上限复用 `maxOutputBytes`，超限截断并标记 `truncated`（与本地 runner 语义一致）；默认轮询间隔不低于 5s |
| 自研序列化实现缺陷导致误解析            | 错误诊断结论           | 读路径只做"搬运"，语义解析全部复用已验证的 `jfr print`；解析失败整段作废并报错，不输出半份报告               |
