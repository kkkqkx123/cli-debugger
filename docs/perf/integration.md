# 集成方案

本文说明 `src/perf/` 能力域如何与项目各既有子系统集成。总原则：**共享基础设施，独立能力域，最小侵入**。

## 1. 集成总览

| 既有子系统 | 集成方式 | 侵入度 |
|-----------|---------|:------:|
| 协议层 `src/protocol/` | 新增可选接口 `PerfCapable`（不改 `DebugProtocol`），JDWP/Dlv/LLDB 客户端实现 | 低 |
| SDK `src/sdk/` | `Debugger` 增加 `perf` 访问器；新增 `createPerfAnalyzer` 工厂导出 | 低 |
| CLI `src/cli/` | 新增 `perf` 命令组；注册进 commander | 低 |
| 会话 `src/session/` | 扩展 `PerfTarget` 携带 `sessionId` 关联；不改造 SessionManager 核心 | 极低 |
| 监控 `src/monitor/` | GcMonitor 复用 Poller 语义（interval/timeout/abort） | 低（复用，不修改） |
| 平台 `src/platform/` | TargetResolver 复用 `ProcessDiscoverer`；新增平台探测（`/proc`、perf 能力） | 低 |
| 配置 `src/types/config.ts` | 新增 `PerfConfigSchema`，挂入 `AppConfig` | 低 |
| 输出 `src/output/` | 复用 text/json/table；新增 report 渲染器 | 低 |
| 错误 `src/protocol/errors.ts` | 新增 `PerfError`（复用 `APIError` 骨架） | 低 |
| 包导出 `package.json` | 新增 `./perf` 子路径导出 | 低 |

## 2. 协议层集成

### 2.1 可选能力接口

`src/perf/capability.ts` 定义 `PerfCapable`，各协议客户端按自身能力实现：

```typescript
// JDWPClient 实现（新增方法，不修改既有接口）
class JDWPClient implements DebugProtocol, ExtendedDebugProtocol, PerfCapable {
  async resolvePerfTarget(): Promise<PerfTarget | null> {
    // 1. 通过 findProcessByPort(this.config.port) 反查 PID
    // 2. 从 /proc/<pid>/cmdline 解析 java.home
    // 3. 校验是 JVM 进程
    return { pid, runtime: "jvm", jdkHome, source: "port" };
  }
  supportsPerf(): boolean {
    return true;
  }
}
```

`src/perf/index.ts` 导出 `supportsPerf(client)` 守卫函数；`Debugger.perf` 内部用它判断会话目标是否可分析，不可分析时给出明确错误而非静默失败。

### 2.2 自动注册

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
// Python（P1，py-spy / cProfile / tracemalloc）
registerPerfTool("py-spy", createPySpyTool());
registerPerfTool("cprofile", createCProfileTool());
// Node / V8（P1，--cpu-prof / --trace-gc / CDP）
registerPerfTool("node-prof", createNodeProfTool());
// 原生（P1，valgrind / heaptrack / strace / bpftrace）
registerPerfTool("perf", createPerfTool());
registerPerfTool("valgrind", createValgrindTool());
registerPerfTool("heaptrack", createHeaptrackTool());
registerPerfTool("strace", createStraceTool());
registerPerfTool("bpftrace", createBpftraceTool());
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
        // 从当前会话推导目标
        resolveTarget: async () => {
          const client = this.requireClient();
          if (supportsPerf(client)) {
            return client.resolvePerfTarget();
          }
          return null;
        },
      });
    }
    return this._perf;
  }
}
```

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

### 3.3 Presets / ConfigBuilder

`src/sdk/config/presets.ts` 增加 `Presets.perf` 预设与 `ConfigBuilder` 的 perf 链式方法，便于快速构造分析配置。

## 4. CLI 集成

### 4.1 命令组结构

在 `src/cli/index.ts` 增加 `perf` 命令组（沿 commander 父子命令模式，同 `break` 组）：

```text
dap perf probe                        # 列出 JVM / Go / Node 进程并解析目标
dap perf probe --jvm | --go | --python | --node | --all   # 按 runtime 过滤
# 通用能力（按 runtime 自动分发工具链）
dap perf cpu --pid <pid> [--duration 5000]        # CPU 采样画像（perf / pprof / py-spy / --cpu-prof）
dap perf stat --pid <pid>             # perf stat 事件计数（原生）
dap perf memory --pid <pid> [--duration 10000]    # memoryProfile：跨语言内存画像
dap perf gc --pid <pid> [--interval 1000] [--duration 10000]  # gcAnalysis：jstat / trace-gc / Go GC
dap perf checkup --pid <pid> [--format json|markdown] [--output-file x.md]
dap perf diff --pid <pid> [--interval 10000] [--top 20]   # heapDiffAnalysis（按 runtime 分发）
dap perf hang --pid <pid> [--samples 3]           # jstack / goroutine / py-spy dump
# JVM 专属（JDK 工具链）
dap perf heap --pid <pid>             # 堆摘要 + 直方图 top（jmap）
dap perf histo --pid <pid> [--live] [--top 20]
dap perf dump --pid <pid> --file heap.hprof
dap perf threads --pid <pid> [--only-deadlocks]   # jstack
# Go 专属
dap perf go-cpu --pid <pid> [--duration 5000]     # go tool pprof CPU
dap perf go-goroutine --pid <pid>                 # goroutine 转储
dap perf go-heap --pid <pid>                      # pprof heap
# Python 专属
dap perf py-dump --pid <pid>          # py-spy dump 栈转储
dap perf py-record --pid <pid> [--duration 8000]  # py-spy record 火焰图
# Node 专属
dap perf node-cpu --pid <pid> [--duration 8000]   # CDP Profiler 采样
dap perf node-heap --pid <pid>                    # CDP 堆快照
dap perf node-gc --log ./trace-gc.log             # 解析 --trace-gc 日志
# 原生专属
dap perf syscalls --pid <pid> [--duration 5000]   # strace -c 汇总
```

### 4.2 目标解析优先级

CLI 统一处理 `--pid` / `--port`（等价 `--attach host:port`，仅本机）/ 进程名参数：

```text
--pid <pid>             直接指定
--port <port>           经 findProcessByPort 反查（本地调试会话场景）
--name <pattern>        经 findProcessByName 匹配（多结果时提示选择）
--endpoint <url>        直接指定 HTTP 端点（Go pprof / CDP），跳过 PID 解析
（未指定时）              若存在当前 debug 会话，用 PerfCapable.resolvePerfTarget
```

运行时识别：`TargetResolver` 按进程名/命令行自动判断 `runtime`（java/python3/node/Go 二进制特征），`probe` 命令支持按 runtime 过滤输出。

### 4.3 输出与错误

- 复用 `writeTable` / `writeResult` / `writeError`（`src/cli/formatter.ts`），`--json` 全局参数自动生效
- `checkup` / `cpu` / `diff` / `hang` 支持 `--output-file`，落盘 markdown/json 报告
- `PerfError` 的 `suggestions` 渲染为友好提示；退出码约定：`0` 成功、`1` 常规错误、`2` 目标不可达、`3` 工具不可用

## 5. 会话与目标关联

- 调试会话产生的 `PerfTarget` 记录 `sessionId`，允许 `dap perf` 在无 `--pid` 时自动关联当前会话
- `SessionManager` 不改造；仅在 `SessionInfo` 可选增加 `perfTarget?: PerfTarget` 字段（向后兼容）
- 多会话场景：`dap perf --session <id>` 沿用全局 `--session` 选项机制

## 6. 监控集成

- `GcMonitor.sample()` 内部复用 `Poller` 的 interval/timeout/abort 语义（不修改 Poller，仅同构实现）
- `CpuProfiler.top()` 返回 `AsyncCommandHandle`（提供 `cancel()`），与 `WatchHandle` 的取消语义对齐
- 连续采样支持 `onSample` 流式回调，可与 CLI `--watch` 语义叠加

## 7. 配置集成

`PerfConfigSchema` 挂入 `AppConfig`（`plugins.perf`），配置加载优先级沿用项目现有规则：

```text
默认值 < 配置文件(configs/example.yaml) < 环境变量(DEBUGGER_PERF_*) < CLI 参数
```

示例配置（`configs/example.yaml`）：

```yaml
plugins:
  perf:
    jdkHome: "/usr/lib/jvm/java-17"
    timeout: 30000
    sampleInterval: 1000
    outputDir: "./perf-artifacts"
    allowDestructive: true
```

## 8. 平台集成

### 8.1 进程发现复用

`TargetResolver` 依赖 `getProcessDiscoverer()`（`src/platform/process.ts`），不做重复实现；补充两个平台专属探针：

- `src/perf/tools/proc.ts`：Linux 读取 `/proc/<pid>/cmdline`、`/proc/<pid>/status`、`/proc/sys/kernel/perf_event_paranoid`
- macOS/Windows 探测：`ps` / PowerShell 等价命令

### 8.2 权限与安全检查

| 检查项 | 实施方式 |
|--------|---------|
| 工具存在性 | 搜索 PATH + `toolPaths` 覆盖；JDK 工具按 `java.home/bin` 解析 |
| perf 权限 | 读取 `perf_event_paranoid`；试运行 `perf stat -p <self>` |
| Attach 权限 | 检查 `euid` 是否等于目标进程 uid（Linux `/proc/<pid>/status`） |
| 输出目录可写 | `dump`/报告落盘前校验目录存在与可写 |
| 参数注入 | `ExternalCommandRunner` 默认白名单校验 |

## 9. 测试策略与验收

集成验证分三层，详见 `roadmap.md` 第 5 节：

1. 单元测试：解析器（jmap/jstack/jstat/perf 输出 fixture）、runner（mock spawn）、registry
2. 集成测试：真实 JDK（fixtures 复用 `tests/e2e/fixtures/java/`），启动 JVM 验证 jps/jmap/jstack/jstat 全链路
3. 端到端：`dap perf checkup` 在真实进程上产出报告

## 10. 向后兼容

- 所有新增均为可选能力：不改变既有协议客户端行为，`supportsPerf()` 返回 false 的客户端不受影响
- `Debugger.perf` 为新增访问器，不影响 query/assert/format
- `SessionInfo` 新字段可选，不影响现有消费者
- 错误码新增独立域（`perf.*`），不重定义既有错误码
