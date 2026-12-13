# P1 高频工具补充分阶段实施设计

状态：**已完成**（2026-12-13：P1-1、P1-2、P1-3a、P1-3b、P1-4、P1-5 全部落地）
范围：只补齐设计文档 `docs/plan/existing-language-tool-coverage-design.md` 中 P1 阶段的能力，不新增运行时、不新增语言协议族。
关联文档：`docs/plan/existing-language-tool-coverage-design.md`、`docs/perf/README.md`、`docs/tests/language-prerequisites.md`。

## 一、目标与边界

P1 原始清单约 30 项能力，并包含 3 个实验性调试协议的协议级 e2e。一次性全部落地会让评审、验证与回滚边界过大，因此拆成 6 个可独立验收的阶段。

- 每个阶段必须自带 catalog 条目、dispatch 分支、解析器或执行器、单测、文档更新。
- 外部工具缺失时只返回 `perf.tool_not_found` 与 `fallback`，不在本仓库内安装工具。
- 不改变既有能力名称、参数语义与既有输出字段；新增字段一律可选。
- 新能力的结果类型优先复用 `CpuProfile`、`MemoryProfile`、`CallProfile`、`CpuDiffResult`、`PerfArtifact` 等既有类型。

## 二、阶段划分

| 阶段 | 主题 | 能力 | 状态 |
| --- | --- | --- | --- |
| P1-1 | 契约骨架 | `recipes.ts`、`BenchmarkResult`、`PerfResultKind` 守护、工具定义补齐 | 已实施 |
| P1-2 | 跨语言交付能力 | `benchmark.compare`、`profile.diff`、`symbolize` | 已实施 |
| P1-3a | 语言高频第一批 | `go.benchstat`、`node.prof`、`ruby.callgrind` | 已实施 |
| P1-3b | 语言高频第二批 | `python.memray`、`python.tracemalloc`、`php.trace`、`jvm.jmh`、`jvm.jfr.events` | 已实施 |
| P1-4 | .NET、Native 与平台工具 | `dotnet.bench`、`dotnet.gcdump.diff`、`dotnet.sos`、`dotnet.trace.providers`、`go.pprof.diff`、`node.heap.diff`、`native.gprof`、`native.perf.mem`、`native.perf.sched`、`native.eu-stack`、`native.pstack`、`native.bpftrace`、`native.bcc` | 已实施 |
| P1-5 | 调试协议补齐 | dotnet/ruby/php 适配器托管与协议级 e2e、LLDB objc/swift/rust e2e | 已实施 |

实施顺序固定为 P1-1 → P1-2 → P1-3a → P1-3b → P1-4 → P1-5。前一阶段的构建、单测与文档未通过时，不进入下一阶段。

## 三、P1-1 契约骨架

### 3.1 配方表 `src/perf/recipes.ts`

新增 `CapabilityRecipe` 与 `CAPABILITY_RECIPES`，描述“能力如何落地”，而不是把新逻辑继续堆进 `dispatch` 大 switch：

```ts
interface CapabilityRecipe {
  capability: string;
  tools: string[];            // 按优先级排列，首个为主工具
  parser?: string;            // 解析器标识
  output: PerfResultKind;     // 受控结果枚举
  fallback?: string;          // 失败时推荐的能力名
  platforms?: PerfPlatform[];
  consent?: "none" | "high-overhead";
}
```

约束：

- `capability` 必须存在于 catalog，`output` 必须等于 catalog 的 `outputKind`。
- `fallback` 必须指向已存在能力且不能自引用。
- `tools` 必须能在 `DEFAULT_TOOLS` 中找到定义。
- `consent: "high-overhead"` 的能力必须在 catalog 标记 `destructive: true`。
- 配方表只登记已实施能力；待实施能力不提前登记，避免一致性测试被迫放行未实现项。

### 3.2 结果枚举 `PerfResultKind`

把 catalog 中自由字符串 `outputKind` 收敛到受控字符串联合 `PERF_RESULT_KINDS`。`outputKind` 字段暂不改成强类型，避免一次性改动全部 70 余条目；新增单测断言“每个 catalog 条目的 `outputKind` 都在枚举中”，先冻结词表，后续再在 P2 收紧类型。

### 3.3 `BenchmarkResult`

新增 `src/perf/types/benchmark.ts`，作为 JMH / benchstat / BenchmarkDotNet / criterion / go test 基准的统一结果：

- `BenchmarkResult.tool`、`runtime`、`benchmarks[]`、可选 `comparison[]`、可选 `findings[]`。
- 每条 `BenchmarkEntry` 包含名称、指标数组（`ns/op`、`B/op`、`allocs/op`、`score` 等）与可选原始样本。
- `BenchmarkComparison` 记录 baseline/current/delta/verdict，供 `benchmark.compare` 与后续 gate 使用。

### 3.4 工具定义补齐

补齐既有实现已调用但未登记的工具定义：`viztracer`、`addr2line`、`llvm-symbolizer`、`eu-addr2line`、`debuginfod-find`。`security.ts` 的 `OVERHEAD_LEVELS` 同步补齐，P0-5 的一致性单测继续覆盖。

### 3.5 验收

- `npm run typecheck` 通过。
- `src/perf/__tests__/recipes.test.ts` 覆盖能力存在性、fallback、工具定义、平台子集、开销门禁与结果枚举。
- catalog / tool-registration 既有单测保持通过。

## 四、P1-2 跨语言交付能力

### 4.1 `benchmark.compare`

- 输入：`--baseline-file` 与 `--file`，均为 `BenchmarkResult` JSON 或 JMH JSON 数组。
- 解析：`src/perf/parsers/common/benchmark.ts` 统一归一化为 `BenchmarkResult`。
- 对比：`src/perf/compose/benchmark-compare.ts` 按基准名与指标名计算 `deltaPercent`，超过 `--top` 截断；回归超过 5% 产生 `BENCHMARK_REGRESSION` finding。
- 输出：`BenchmarkResult`（含 `comparison`）。
- 降级：输入不是可识别格式时返回 `perf.output_parse_error`，保留原始文件提示。

### 4.2 `profile.diff`

- 输入：`--baseline-file` 与 `--file`，支持 `CpuProfile` JSON 或 folded stacks 文本。
- 解析：`src/perf/parsers/common/profile-input.ts` 把两种输入归一化为 `CpuProfile`；folded 文本按叶子帧聚合 hot spot。
- 对比：复用 `cpuDiff()`，输出 `CpuDiffResult`。
- 降级：输入为空或没有有效帧时返回 `perf.output_parse_error`。

### 4.3 `symbolize`

- 输入：`--folded`、可选 `--binary` 与 `--debuginfod-url`。
- 实现：folded 解析为 `CpuProfile` 后调用既有 `NativeProfiler.symbolizeProfile()`，输出 `{ profile, symbolization }`。
- 降级：符号化器缺失时保留原地址并返回结构化 `symbolization.degradations`，不抛出硬失败。

### 4.4 验收

- 三个能力均标记 target-free，不要求解析目标进程。
- 新增 `compose/__tests__/benchmark-compare.test.ts` 与解析器夹具单测。
- dispatch 单测覆盖“缺少输入文件”“正常对比”“符号化结果透传”。

## 五、P1-3a 语言高频第一批

### 5.1 `go.benchstat`

- 执行：`go test -run=^$ -bench=. -benchmem`，支持 `--bench-time` 与包模式 `--command`。
- 解析：`src/perf/parsers/go/bench.ts` 解析 `ns/op`、`B/op`、`allocs/op`，同一基准多行样本取中位数。
- 输出：`BenchmarkResult`（`tool: "go-bench"`）。
- 降级：Go 工具链缺失时 `tool_not_found` + `go.bench` fallback；无 benchmark 行时 `output_parse_error`。

### 5.2 `node.prof`

- 输入：`--file`（既有 `node --prof-process` 文本）或 `--command`（重新执行 `node --prof` 并处理 isolate 日志）。
- 解析：`src/perf/parsers/node/node-prof.ts` 解析 `[JavaScript]` / `[C++]` 段落的 ticks，输出 `CpuProfile`。
- 降级：缺少 V8 日志或没有可解析段时 `output_parse_error` + `node.cpu` fallback。

### 5.3 `ruby.callgrind`

- 执行：复用 `ruby-prof`，新增 `--printer=callgrind` 路径，不改变既有 `rubyProf()` 的默认 printer。
- 解析：复用 `parseCachegrindFile()`，输出 `CallProfile`。
- 降级：ruby-prof 缺失时 `tool_not_found` + `ruby.cpu` fallback。

### 5.4 验收

- 三个解析器各有正常输出与格式漂移/空输出夹具。
- `go.benchstat` 支持注入 runner，保持 SSH/daemon 语义。
- dispatch 单测覆盖 `--file` 与 `--command` 两条路径。

## 六、P1-3b 语言高频第二批（已实施）

| 能力 | 关键工作 | 落地说明 |
| --- | --- | --- |
| `python.memray` | `memray run` + `memray flamegraph --json` 解析为 `MemoryProfile` | 解析器接受树形/数组两种 memray JSON 形状，仅聚合叶子节点；版本漂移时 `output_parse_error` 并保留原始产物 |
| `python.tracemalloc` | `-X tracemalloc` + atexit 快照注入，复用 `MemoryTrace` | 包装脚本以单参数 `-c` 注入，远端 runner 无需额外文件；快照 JSON 输出在 stderr |
| `php.trace` | Xdebug `mode=trace` `.xt` 解析为 `CallProfile` | 解析器按函数名列位置自适应 file format 2/4，开闭行配对计算 inclusive/self 时间 |
| `jvm.jmh` | 运行用户 JMH 命令并解析 JSON/CSV 为 `BenchmarkResult` | 用户命令未带 `-rf` 时自动补 `-rf json -rff <tmp>`；`--file` 自动探测 JSON/CSV |
| `jvm.jfr.events` | 扩展现有 `jfr print --json` 解析分配/socket/锁/异常 | 新增 `JfrEventsResult` 结果类型与 `jfr-events` 解析器，字段拼写兼容 JDK 14-21 |

## 七、P1-4 .NET、Native 与平台工具（已实施）

- .NET：`dotnet.bench`（BenchmarkDotNet JSON/命令）、`dotnet.gcdump.diff`（gcdump JSON 聚合 + 共享 histogram diff）、`dotnet.sos`（dotnet-dump analyze 任一 SOS 命令）、`dotnet.trace.providers`（list-profiles）。
- Go/Node：`go.pprof.diff`（pprof -top / folded / CpuProfile JSON 统一归一化后复用 `cpuDiff`）、`node.heap.diff`（V8 .heapsnapshot 解析为 `HistogramResult` 后共享 `diffHistograms`）。
- Native：`native.gprof`（flat profile 文本或 gmon.out + 二进制）、`native.perf.mem`、`native.perf.sched`（新增 `SchedulerAnalysis` 结果类型）、`native.eu-stack`、`native.pstack`（共用 `parseNativeStackDump`）。
- bcc/bpftrace：`native.bpftrace`（脚本一级化，consent 门禁）、`native.bcc`（BCC 工具目录探测 + 透传），统一登记开销、权限与 fallback。
- 所有外部工具只做探测、执行与产物导入，不自动安装。

## 八、P1-5 调试协议补齐（已实施）

- dotnet/ruby/php：新增 `src/protocol/dap/hosting.ts` 适配器托管（`adapterHosting` 配置：command/env/port/waitFor，命令行支持 `{port}` 占位符），`connect` 前拉起适配器、失败与 `close` 时统一回收；异常断点与变量递归复用 DAP 基类既有实现。
- 协议级 e2e：`tests/e2e/scenarios/experimental/` 下 dotnet（netcoredbg/SDK 探测）、ruby（rdbg）、php（环境变量注入适配器命令）三个场景，缺件 skip。
- LLDB：`tests/e2e/scenarios/native/lldb-languages.test.ts` 覆盖 swiftc/rustc/clang(objc) 三个语言场景，编译器缺失时 skip。
- 统一采用“探测优先、缺件跳过、负向常绿”，不把外部适配器缺失当作回归。

## 九、测试与验收

- 一致性守护：catalog ↔ dispatch ↔ recipes ↔ 工具定义 ↔ `REMOTE_SUPPORT`。
- 解析器：每个新增解析器至少覆盖正常输出与格式漂移/空输出。
- dispatch：每个新增能力至少一条成功路径与一条缺参/缺文件负向路径。
- 构建：`npm run typecheck`、`npx vitest run src/perf` 通过；e2e 缺件 skip。

## 十、风险与回滚

| 风险 | 对策 |
| --- | --- |
| 新能力污染既有 69 条契约 | 新增字段可选，旧字段不改；catalog 单测断言旧漂移修复值不变 |
| recipes 与 dispatch 再次漂移 | 配方表只登记已实施能力，一致性单测强制校验 |
| 外部工具版本漂移 | 解析器夹具 + `output_parse_error` + 保留原始产物 |
| 阶段边界失控 | 每阶段独立验收；未通过不进入下一阶段 |

回滚以阶段为单位：删除该阶段新增的能力条目、dispatch 分支、解析器与单测即可，不影响既有能力。

## 十一、状态追踪

| 项目 | P1-1 | P1-2 | P1-3a | P1-3b | P1-4 | P1-5 |
| --- | --- | --- | --- | --- | --- | --- |
| catalog 条目 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| dispatch | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 解析器/执行器 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 单测 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| 文档 | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |