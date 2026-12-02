# 集成方案

本文说明 `src/perf/` 能力域如何与项目各既有子系统集成。总原则：**共享基础设施，独立能力域，最小侵入**。

## 1. 集成总览

| 既有子系统 | 集成方式 | 侵入度 |
|-----------|---------|:------:|
| 协议层 `src/protocol/` | 新增可选接口 `PerfCapable`（不改 `DebugProtocol`），JDWP/Dlv/LLDB 客户端实现 | 低 |
| SDK `src/sdk/` | `Debugger` 增加 `perf` 访问器；新增 `createPerfAnalyzer` 工厂导出 | 低 |
| CLI `src/cli/` | 新增 `perf` 命令组；注册进 commander | 低 |
| 会话 `src/session/` | 扩展 `PerfTarget` 携带 `sessionId` 关联；不改造 SessionManager 核心 | 极低 |
| 监控 `src/perf/watch.ts` | GcMonitor 复用 Poller 语义（interval/timeout/abort） | 低（复用，不修改） |
| 平台 `src/platform/` | TargetResolver 复用 `ProcessDiscoverer`；新增平台探测（`/proc`、perf 能力） | 低 |
| 配置 `src/types/config.ts` | 新增 `PerfConfigSchema`，挂入 `AppConfig` | 低 |
| 输出 `src/cli/formatter.ts` + `src/sdk/format/` | CLI 使用 write* 辅助；SDK 使用字符串渲染；perf 报告独立 | 低 |
| 错误 `src/protocol/errors.ts` | 新增 `PerfError`（独立域，字符串错误码；不复用 number code） | 低 |
| daemon `src/daemon/` | 新增 `perf.run` / `perf.resolveTarget` IPC 命令与 `DaemonCommandRunner` | 中 |
| IPC `src/ipc/` | 复用 length-prefixed JSON 帧；产物以路径 + 大小回传 | 低 |
| 安全 `src/perf/security.ts` | 开销等级、敏感数据脱敏、命令审计 | 低 |
| 文档 `docs/命令速查.md`、`README.md` | 同步 perf 命令与能力清单 | 低 |
| 包导出 `package.json` | 新增 `./perf` 子路径导出 | 低 |

## 2. 协议层集成

### 2.1 可选能力接口

`src/perf/capability.ts` 定义 `PerfCapable`，各协议客户端按自身能力实现：

```typescript
// JDWPClient 实现（新增方法，不修改既有接口）
class JDWPClient implements DebugProtocol, ExtendedDebugProtocol, PerfCapable {
  async resolvePerfTargetHint(): Promise<PerfTargetHint | null> {
    // 只提供自己确定的线索；PID / runtime / java.home 由 TargetResolver 统一解析
    return { port: this.config.port, host: this.config.host, source: "port" };
  }
  supportsPerf(): boolean {
    return true;
  }
}
```

`src/perf/index.ts` 导出 `supportsPerf(client)` 守卫函数；`Debugger.perf` 内部用它判断会话目标是否可分析，不可分析时给出明确错误而非静默失败。

### 2.2 各协议目标获取现状（实现前置条件）

v1 设计假设“协议客户端持有目标 PID”，但当前代码并非如此。实现 `PerfCapable` 前必须先补齐：

| 协议 | 当前持有的信息 | 缺口 | 补充方式 |
|------|--------------|------|---------|
| JDWP | `host` / `port`（端口即目标 JVM） | 无 | `findProcessByPort` + `/proc/<pid>/cmdline` 推导 `java.home` |
| Dlv | `host` / `port`（端口是 dlv server，不是 Go 目标） | 目标 PID、pprof 端点 | dlv RPC `ProcessPid`，或 daemon launch 的 `targetPid` |
| DebugPy | `host` / `port`（端口是 debugpy adapter） | 目标 PID | 解析 DAP `process` 事件或 launch 配置中的 `processId` |
| LLDB | bridge 脚本 `GetProcessID()` 已可用 | 客户端未暴露 | 新增 `LLDBClient.pid()` |
| JsDebug | `config.port` 即 inspector 端口；`CdpTransport` 已导出 | `Profiler` / `HeapProfiler` 域未实现 | 复用 `CdpTransport.send()` 新增域封装 |

### 2.3 CDP Profiler 集成细节

现有 `CdpDebugClient` 只启用 `Runtime` / `Log` / `Debugger` 域（`src/protocol/js-debug/cdp-client.ts`），没有 `Profiler` / `HeapProfiler`。`NodeProfiler` 不应另起 WebSocket，而应：

1. 复用已导出的 `CdpTransport`（`src/protocol/js-debug/index.ts`）建立连接；
2. 依次调用 `Profiler.enable` -> `Profiler.start` -> 等待 `durationMs` -> `Profiler.stop`；
3. 把 `Profiler.stop` 返回的 `profile` JSON 解析为 `CpuProfile.foldedStacks`；
4. 堆快照调用 `HeapProfiler.takeHeapSnapshot`（`reportProgress` 事件），解析后归一到 `HistogramResult`。

### 2.4 自动注册

在 `src/perf/index.ts` 模块加载时自动注册内置工具（与 `src/protocol/index.ts` 自动注册协议同模式）：

```typescript
import { registerPerfTool } from "./registry.js";
// JDK 工具链（P0，跨平台）
registerPerfTool("jps", createJpsTool());
registerPerfTool("jmap", createJmapTool());
registerPerfTool("jstack", createJstackTool());
registerPerfTool("jstat", createJstatTool());
registerPerfTool("jcmd", createJcmdTool());
// Go（P1，HTTP pprof，支持远程）
registerPerfTool("go-pprof", createGoPprofTool());
registerPerfTool("go-trace", createGoTraceTool());
// Python（P1，py-spy / cProfile / tracemalloc / pyinstrument / scalene）
registerPerfTool("py-spy", createPySpyTool());
registerPerfTool("cprofile", createCProfileTool());
// Node / V8（P1，--cpu-prof / --trace-gc / CDP / 诊断报告）
registerPerfTool("node-prof", createNodeProfTool());
registerPerfTool("node-report", createNodeReportTool());
// 原生（P1，valgrind / heaptrack / strace / bpftrace / cachegrind / helgrind）
registerPerfTool("perf", createPerfTool());
registerPerfTool("valgrind", createValgrindTool());
registerPerfTool("heaptrack", createHeaptrackTool());
registerPerfTool("strace", createStraceTool());
registerPerfTool("bpftrace", createBpftraceTool());
// JVM 增强（P1）
registerPerfTool("jfr", createJfrTool());
registerPerfTool("async-profiler", createAsyncProfilerTool());
// 系统资源（P2）
registerPerfTool("system", createSystemTool());
```

第三方可通过 `registerPerfTool("my-tool", factory)` 扩展（与 `registerProtocol` 对称），支持自定义性能工具接入。

## 3. SDK 集成

### 3.1 Debugger.perf 访问器

仿照 `query` / `assert` / `format` 的懒加载模式：

```typescript
// src/sdk/debugger.ts 扩展
import { createPerfAnalyzer } from "../perf/index.js";

export class Debugger {
  private _perf: PerfAnalyzer | null = null;

  /** 性能分析模块（与 query/assert/format 同模式，懒加载） */
  get perf(): PerfAnalyzer {
    if (!this._perf) {
      this._perf = createPerfAnalyzer({
        // 只提供线索；TargetResolver 负责 PID / runtime / java.home 解析
        resolveTargetHint: async () => {
          const client = this.requireClient();
          return supportsPerf(client) ? client.resolvePerfTargetHint() : null;
        },
        config: this._config,
        sessionId: this.info.id,
      });
    }
    return this._perf;
  }
}
```

`PerfAnalyzer.probe.currentTarget()` 使用该回调，经 `TargetResolver` 合并 `/proc` 探针与配置后返回 `PerfTarget`；因此不需要在 `Debugger.info` 中暴露客户端实例。

### 3.2 包导出

`package.json` 新增：

```json
{
  "exports": {
    "./perf": {
      "import": "./dist/perf/index.js",
      "types": "./dist/perf/index.d.ts"
    }
  }
}
```

`src/index.ts` 与 `src/sdk/index.ts` 同时导出 `createPerfAnalyzer` 及全部类型，保证 `cli-debugger` 与 `cli-debugger/perf` 两种入口一致。

**落地注意**：当前 `package.json` 只有 `.` / `./protocol` / `./cli` / `./sdk/*` / `./daemon` 子路径，**没有** `./perf`；`files: ["dist"]` 已覆盖新增产物。`tsconfig.build.json` 继承 `tsconfig.json` 的 `include`，新增 `src/perf/` 会自动纳入构建，无需额外配置。

### 3.3 Presets / ConfigBuilder

`src/sdk/config/presets.ts` 当前只返回 `DebugConfig`（`jdwp` / `dlv` / `lldb` / `pyDebug` / `jsDebug`），没有 perf 字段。**不建议**把 `PerfConfig` 塞进 `DebugConfig`（会污染连接配置、影响 Zod 校验）。

建议新增独立入口：

```typescript
// src/perf/presets.ts
export const PerfPresets = {
  jvm: { jdkHome: undefined, allowDestructive: false, timeout: 30000 },
  go: { goPprofEndpoint: "http://127.0.0.1:6060/debug/pprof/" },
  python: { timeout: 30000, sampleInterval: 1000 },
  node: { nodeInspectorPort: 9229 },
  native: { allowDestructive: false },
} as const;

createPerfAnalyzer({ ...PerfPresets.jvm, outputDir: "./artifacts" });
```

`ConfigBuilder` 保持只构建调试连接；perf 配置通过 `createPerfAnalyzer(config)` 或 `Debugger.perf.configure(partial)` 设置。

## 4. CLI 集成

### 4.1 命令组结构

在 `src/cli/index.ts` 增加 `perf` 命令组（沿 commander 父子命令模式，同 `break` 组）：

```text
dap perf probe [--jvm | --go | --python | --node | --all]   # 列出进程并解析目标
# 通用能力（按 runtime 自动分发工具链）
dap perf cpu --pid <pid> [--duration 5000]           # on-CPU 采样画像
dap perf cpu-stat --pid <pid> [--duration 5000]      # perf stat 事件计数（原 perf stat，避免与工具名混淆）
dap perf off-cpu --pid <pid> [--duration 5000]       # async-profiler wall / perf off-cpu / fgprof
dap perf trace --pid <pid> [--duration 5000] [--file x.json]  # Go runtime/trace 或 JFR 轨迹
dap perf memory --pid <pid> [--duration 10000]       # memoryProfile：跨语言内存画像
dap perf gc --pid <pid> [--interval 1000] [--duration 10000]  # gcAnalysis
dap perf checkup --pid <pid> [--format json|markdown] [--output-file x.md] [--yes]
dap perf diff --pid <pid> [--interval 10000] [--top 20]       # heapDiffAnalysis
dap perf cpu-diff --baseline a.json --current b.json          # CPU 回归对比
dap perf hang --pid <pid> [--samples 3]                       # 死锁 / 阻塞 / 自旋
dap perf lock --pid <pid> [--duration 5000] [--tool auto|jstack|async-profiler|perf-lock|helgrind]
dap perf io --pid <pid> [--duration 5000] [--top 20]          # IO 画像
dap perf system --pid <pid>                                    # CPU / RSS / PSS / cgroup
dap perf baseline --pid <pid> [--capture full|cpu|memory|gc|system] [--output-file baseline.json]
# JVM 专属（JDK 工具链 + JFR / async-profiler）
dap perf heap --pid <pid>             # 堆摘要 + 直方图 top（jmap）
dap perf histo --pid <pid> [--live] [--top 20]
dap perf dump --pid <pid> --file heap.hprof --yes
dap perf threads --pid <pid> [--only-deadlocks]   # jstack
dap perf jfr --pid <pid> [--duration 15000] [--file x.jfr]
dap perf async-cpu --pid <pid> [--duration 5000] [--event cpu|wall|alloc|lock]
dap perf jinfo --pid <pid>
dap perf nmt --pid <pid>              # jcmd VM.native_memory
# Go 专属
dap perf go-cpu --pid <pid> [--duration 5000]     # pprof CPU
dap perf go-goroutine --pid <pid>                 # goroutine 转储
dap perf go-heap --pid <pid>                      # pprof heap
dap perf go-trace --pid <pid> [--duration 5000]   # runtime/trace
dap perf go-bench [--bench .] [--profiles cpu,mem,block,mutex]
# Python 专属
dap perf py-dump --pid <pid>                      # py-spy dump
dap perf py-record --pid <pid> [--duration 8000]  # py-spy record
dap perf py-instrument --pid <pid>                # pyinstrument
dap perf py-scalene --pid <pid>                   # scalene
# Node 专属
dap perf node-cpu --pid <pid> [--duration 8000]   # CDP Profiler
dap perf node-heap --pid <pid>                    # CDP 堆快照
dap perf node-gc --log ./trace-gc.log             # 解析 --trace-gc 日志
dap perf node-report --pid <pid>                  # 诊断报告
dap perf node-loop --pid <pid> [--duration 5000]  # 事件循环延迟
dap perf node-snapshot --pid <pid>                # --heapsnapshot-signal
# 原生专属
dap perf syscalls --pid <pid> [--duration 5000]   # strace -c 汇总
dap perf cachegrind -- <command>                  # 缓存 / 分支分析
dap perf helgrind -- <command>                    # 竞态 / 锁顺序
dap perf symbol-quality --pid <pid>               # 符号质量检查
```

### 4.2 目标解析优先级

CLI 统一处理 `--pid` / `--port`（等价 `--attach host:port`，仅本机）/ 进程名参数：

```text
--pid <pid>             直接指定（校验存在、uid、startTime）
--port <port>           经 findProcessByPort 反查（本地调试会话场景）
--name <pattern>        经 findProcessByName 匹配（多结果时提示选择）
--endpoint <url>        直接指定 HTTP / CDP 端点，跳过 PID 解析
--jmx <url>             远程 JVM：JMX / JFR streaming 端点
--remote <host>         经 daemon / SSH 在目标主机执行工具
--session <id>          沿用全局会话选项，自动解析该会话目标
（未指定时）              若存在当前 debug 会话，用 PerfCapable.resolvePerfTargetHint
```

解析完成后统一执行：PID 复用校验（`/proc/<pid>/stat` startTime）、Attach 权限检查（uid 对比）、平台能力探测（`perf_event_paranoid` / `ptrace_scope`）。任一失败返回带 `suggestions` 的 `PerfError`。

运行时识别：`TargetResolver` 按进程名 / 命令行自动判断 `runtime`（java/python3/node/Go 二进制特征），`probe` 命令支持按 runtime 过滤输出。

### 4.3 输出与错误

- **两套输出体系需明确**：CLI 命令复用 `src/cli/formatter.ts` 的 `writeTable` / `writeResult` / `writeError`；SDK 使用 `src/sdk/format/` 的字符串渲染；perf 报告由 `src/perf/output/` 渲染。report 渲染器独立，避免第三套实现。
- `--json` 全局参数对 perf 生效；`checkup` / `cpu` / `diff` / `hang` / `jfr` / `trace` / `lock` / `io` 支持 `--output-file`，落盘 markdown / json 报告。
- `PerfError` 的 `suggestions` 渲染为友好提示（英文文案）；退出码与现有 CLI 对齐：`0` 成功、`1` 常规错误、`2` 目标不可达 / daemon 连接失败、`3` 工具不可用、`4` 权限不足。
- 高风险命令（`dump`、`histo --live`、`checkup --include-stw`）必须同时满足 `allowDestructive=true` 与显式 `--yes`，否则拒绝执行并说明原因。

## 5. Daemon 与远程集成（v2 新增）

### 5.1 现状与问题

- CLI 的 `preAction` 在 `--daemon` / `--socket` / `--project` 时，把所有非 daemon 命令路由到 daemon（`src/cli/index.ts`），并把会话客户端替换为 `DaemonProtocolClient`。
- `DaemonCommands` 当前只有 `hello / status / debug / attach / stop / state / seq / invoke / waitForEvent / await / events / output`（`src/daemon/protocol.ts`），`INVOKE_WHITELIST` 也不包含 perf 方法。
- 若目标进程在 daemon / 远端主机，CLI 本地 `spawn jmap` 会 attach 到错误主机或直接失败。v1 设计完全没有覆盖这条链路。

### 5.2 方案

1. daemon 新增命令：
   - `perf.resolveTarget`：在 daemon 主机解析 PID / runtime / `jdkHome` / 端点；
   - `perf.run`：在目标主机执行工具，回传 `CommandResult` + artifact 路径 + 大小；
   - `perf.artifact`：按需拉取产物（可选，大文件流式传输）。

   > `perf.*` 为逻辑命令名；实现时映射为 `DaemonCommands` 的 camelCase 常量（`perfRun` / `perfResolveTarget` / `perfArtifact`）。
2. `DaemonCommands` 与 `INVOKE_WHITELIST` 增补 `resolvePerfTargetHint` / `perf.resolveTarget` / `runPerfTool`（只读、无破坏性），破坏性命令仍需 daemon 侧 `allowDestructive` 校验。
3. `DaemonCommandRunner` 实现 `ExternalCommandRunner` 接口；`PerfAnalyzer` 在 `--daemon` / `--remote` 时注入。
4. CLI 的 perf 命令组在 `preAction` 中识别为 `parentName === "perf"`，不强制 attach 普通调试会话；需要会话时用 `--session`。
5. 若 `useDaemon=false` 或 daemon 不可达，明确报错 “target may be remote, run locally or enable daemon”，不静默降级。

### 5.3 远程执行矩阵

| 场景 | 执行位置 | 通道 |
|------|---------|------|
| 本机 CLI + 本机进程 | CLI | `LocalCommandRunner` |
| CLI + daemon（同机） | daemon | IPC `perf.run` |
| CLI + 远程 daemon | daemon 主机 | IPC + `remoteProtocol` |
| 远程 JVM（JMX / JFR streaming） | CLI 直连目标 | TCP |
| 远程 Go / Node（pprof / CDP） | CLI 直连端点 | HTTP / WebSocket |
| 无 daemon 的 SSH 目标 | 目标主机 | SSH（P2，独立 transport） |

### 5.4 安全与兼容

- daemon 只执行工具注册表中的工具名，不接受任意可执行路径；
- IPC 请求携带 `sessionId` / `target`，daemon 侧再次做 uid、权限与 PID 复用校验；
- 产物回传限制大小与类型（`.hprof` / `.jfr` / `.pprof` / `perf.data`），禁止任意文件读取。

## 6. 会话与目标关联

- 调试会话产生的 `PerfTarget` 记录 `sessionId`，允许 `dap perf` 在无 `--pid` 时自动关联当前会话
- `SessionManager` 不改造；仅在 `SessionInfo` 可选增加 `perfTarget?: PerfTarget` 字段（向后兼容）
- 注意：`SessionInfo` 会进入 CLI JSON 输出（`src/session/manager.ts`），新增字段必须可选，避免破坏既有快照测试
- daemon 侧 `RemoteSessionMeta` 同步可选 `perfTarget` / `targetPid`；`daemon/launch.ts` 已上报真实 `targetPid`，可直接作为 `PerfTargetHint.launchPid`
- 多会话场景：`dap perf --session <id>` 沿用全局 `--session` 选项机制

## 7. 监控集成

- `GcMonitor.sample()` 内部复用 `Poller` 的 interval/timeout/abort 语义（不修改 Poller，仅同构实现）
- `CpuProfiler.top()` 返回 `AsyncCommandHandle`（提供 `cancel()`），与 `WatchHandle` 的取消语义对齐
- 连续采样支持 `onSample` 流式回调，可与 CLI `--watch` 语义叠加
- **信号与清理（v2 补充）**：长采样（`perf record` / `jstat` / `py-spy record`）在 CLI 收到 `SIGINT` 时必须取消句柄、终止进程组（复用 `daemon/launch.ts` 的进程组经验）、宽限 2s 后 `SIGKILL`，并清理临时产物
- `Poller` 当前没有 `onSample` 回调与返回句柄，GcMonitor 保持同构实现，不强行改造
- `CpuProfiler.top()` / `GcMonitor.sample()` 的取消语义统一为 `cancel(): Promise<void>`

## 8. 配置集成

`PerfConfigSchema` 挂入 `AppConfig`（`plugins.perf`），配置加载优先级沿用项目现有规则：

```text
默认值 < 配置文件(configs/example.yaml) < 环境变量(DEBUGGER_PERF_*) < CLI 参数
```

**v2 修正**：

- `src/types/config.ts` 的 `plugins` 是 `z.record(z.string(), z.unknown())`，直接挂 `PerfConfigSchema` 不会获得校验；需在 `config/loader.ts` 加载后对 `plugins.perf` 单独 `PerfConfigSchema.parse()`。
- `src/sdk/config/loader.ts` 的环境变量映射是固定白名单，`DEBUGGER_PERF_*` 当前不会生效；需新增专用解析。

示例配置（`configs/example.yaml`）：

```yaml
plugins:
  perf:
    jdkHome: "/usr/lib/jvm/java-17"
    timeout: 30000
    sampleInterval: 1000
    outputDir: "./perf-artifacts"
    allowDestructive: false
    maxOutputBytes: 16777216
    keepArtifacts: false
    redact: true
    useDaemon: true
```

## 9. 平台集成

### 9.1 进程发现复用

`TargetResolver` 依赖 `getProcessDiscoverer()`（`src/platform/process.ts`），不做重复实现；但当前 `ProcessInfo` 只有 `pid` / `name` / `command`，且 `process-unix.ts` 的 `parsePs` 实际只填 `pid` / `name`，不足以做运行时识别与权限校验。需补充：

- `src/perf/tools/proc.ts`：Linux 读取 `/proc/<pid>/cmdline`、`/proc/<pid>/status`（uid）、`/proc/<pid>/stat`（starttime）、`/proc/sys/kernel/perf_event_paranoid`、`/proc/sys/kernel/yama/ptrace_scope`
- macOS/Windows 探测：`ps -o pid,comm,args` / PowerShell `Get-CimInstance Win32_Process`
- 扩展 `ProcessInfo` 为可选字段 `command`、`user`、`uid`、`startTime`、`ppid`（保持向后兼容）

### 9.2 权限与安全检查

| 检查项 | 实施方式 |
|--------|---------|
| 工具存在性 | 搜索 PATH + `toolPaths` 覆盖；JDK 工具按 `java.home/bin` 解析 |
| perf 权限 | 读取 `perf_event_paranoid`；试运行 `perf stat -p <self>` |
| ptrace 权限 | 读取 `ptrace_scope`；检查 `CAP_SYS_PTRACE` / root |
| Attach 权限 | 检查 `euid` 是否等于目标进程 uid（Linux `/proc/<pid>/status`） |
| PID 复用 | 比对 `/proc/<pid>/stat` starttime 是否与解析时一致 |
| 容器 | 检查 PID namespace / cgroup；提示 `jattach` 或挂载 `/proc` |
| 输出目录可写 | `dump` / 报告落盘前校验目录存在与可写 |
| 参数注入 | `ExternalCommandRunner` 默认白名单校验；脚本类走 `rawArgs` 且不经 shell |

## 10. 测试策略与验收

集成验证分三层，详见 `roadmap.md`：

1. 单元测试：解析器（jmap/jstack/jstat/perf/JFR/pprof 输出 fixture）、runner（mock spawn）、registry、target（mock discoverer、PID 复用）
2. 集成测试：真实 JDK（fixtures 复用 `tests/e2e/fixtures/java/`），启动 JVM 验证 jps/jmap/jstack/jstat 全链路；Go/Python/Node 复用现有 fixtures
3. 端到端：`dap perf checkup` 在真实进程上产出报告；daemon 模式与远程端点各验证一次

补充场景：无权限（perf / py-spy）、远程 JVM（JMX / JFR streaming）、容器（cgroup / jattach）、PID 被复用、工具输出异常格式。

## 11. 向后兼容

- 所有新增均为可选能力：不改变既有协议客户端行为，`supportsPerf()` 返回 false 的客户端不受影响
- `Debugger.perf` 为新增访问器，不影响 query/assert/format
- `SessionInfo` 新字段可选，不影响现有消费者
- 错误码新增独立域（`perf.*`），不重定义既有错误码
- daemon 新命令为增量，不改既有 IPC 帧格式；旧客户端忽略未知命令即可

## 12. 安全与生产影响（v2 新增）

### 12.1 生产开销等级

按 `design.md` 4.12 的等级表（低 / 中 / 高 / STW）由 `security.ts` 统一判断，CLI / SDK / daemon 共用，禁止各处散落 `allowDestructive`。

### 12.2 敏感数据

- `.hprof` / `.jfr` 可能包含业务数据、SQL、凭据；默认只记录路径与大小，不内联、不自动上传
- 报告默认脱敏（绝对路径、用户名、环境变量、连接串凭据）
- 日志不打印完整命令行（可能含密码），只记录工具名与脱敏参数

### 12.3 命令执行

- 全程 `spawn` 不经 shell；仅允许注册表中的工具
- 脚本类（bpftrace）使用脚本文件或 `rawArgs`，不做字符串拼接
- 工具永不自动 `sudo`；需要提权时由用户在外部完成
- daemon 侧对每个请求再次校验 uid / 权限 / PID 复用

### 12.4 审计

记录 `{ tool, args(脱敏), target, durationMs, exitCode, overheadLevel }`，便于问题追溯；审计日志不含完整产物内容。
