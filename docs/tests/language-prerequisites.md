# 各语言端到端前置条件说明

> 当前进度：路线八项任务已全部合入并验证全绿；原生补充批次完成。新增 native-toolchain 场景（cachegrind/helgrind 正向、gdbstack/offCpu 双分支、包裹命令负向）、native/lldb 调试场景（启动、断点、变量、负向）、语言负向矩阵 native 条目；收紧 strace 与 perf stat 拒绝分支码值断言；修复 cg_annotate 新格式解析、gdb 空栈静默、strace 拒绝码错位三处真实缺陷。

| 路线任务 | 状态 | 位置 |
|---|---|---|
| 探查类命令输出 | 完成 | 守护进程端到端契约文件 |
| 检查命令包络 | 完成 | 同上 |
| 依附类正向 | 完成，本次收紧非法目标码值 | 特权附加场景 |
| 火焰图成功路径 | 完成，本次改为跳过语义 | 性能输出单测 |
| JVM 细分与堆转储 | 完成，本次补充破坏性确认拒绝 | JVM 扩展场景 |
| 守护进程链输出文件 | 完成，本次补充历史命令契约 | 守护进程链文件 |
| 负向矩阵 | 完成，本次补充缺件路径 | 语言负向矩阵 |
| 前置条件说明 | 完成，随本次同步更新 | 本文件 |

本文与端到端用例合入同步更新，用于判断缺件时跳过还是失败。

## 通用原则

- 所有端到端用例先探测再执行，缺件或权限不足时跳过，不视为回归。
- 依附类采样（`strace`/`gdb`/`py-spy`/`rbspy`/`phpspy`、lldb `--pid`）受 Yama `ptrace_scope` 约束：`scope >= 1` 时跟踪进程必须为目标祖先或持有 `CAP_SYS_PTRACE`，派生跟踪器对任意 PID 必然被拒；`scope=1` 仅放行后代目标，不是“同用户即可”。
- 每个用例控制在单分钟内完成，超时按环境问题处理，先跳过再排查。
- 负向用例无额外依赖，通过非法目标或缺失工具路径触发结构化拒绝，不需要提权。
- 固定 JSON 夹具只服务渲染集成层，不作为端到端输入。
- 实时输出只断言形状、关键包含、可解析性与跨产物一致，不做完整黄金比对。

## 语言矩阵

| 语言 | 快乐路径前置 | 负向路径前置 | 位置 |
| --- | --- | --- | --- |
| Go | Go 工具链存在，`pprof` 夹具可通过 `go run` 启动 | 无，需构造非法运行时目标即可 | 快乐路径见 Go 工具链场景，负向见语言负向矩阵 |
| Python | `python3` 存在；`cProfile` 无需附加，`py-spy` 附加需 `ptrace_scope <= 1` 或同用户附加权限 | 无，非法运行时目标即可触发拒绝 | 快乐路径见 Python 工具链场景，附加分支同时覆盖正向与权限拒绝 |
| Node | `node` 存在；`--cpu-prof` 与 `--trace-gc` 无需附加，CDP 采样需 `--inspect` 端口可达 | 无，非法运行时目标即可触发拒绝 | 快乐路径见 Node 工具链场景 |
| JVM | 本地 JDK（含 `jps`、`jmap`、`jstack`、`jstat`、`jcmd`），同用户附加权限；`mem.dump` 需显式允许破坏性操作；`vm.nmt` 需目标以 `-XX:NativeMemoryTracking=summary` 启动 | 无，非法运行时目标即可触发拒绝；`jattach` 缺失时断言工具未找到；NMT 未启用时断言明确拒绝 | 细分能力见 JVM 扩展场景，含标志查询、本地内存、容器友好命令、堆转储、堆差异与容器信号 |
| Rust | `rustc` 与 `valgrind` 存在时走 DHAT；`perf` 存在且 `paranoid <= 2` 时走回退采样 | 无，非法运行时目标即可触发拒绝 | 快乐路径见 Rust 工具链场景 |
| .NET | `dotnet`、`dotnet-trace`、`dotnet-counters` 存在且诊断通道可达 | 无，非法运行时目标即可触发拒绝 | 快乐路径见 .NET 工具链场景，诊断不可达时跳过 |
| Ruby | `ruby` 与 `stackprof`、`ruby-prof`、`memory_profiler` 存在时走包裹执行；`rbspy` 附加需 ptrace 权限 | 无，非法运行时目标即可触发拒绝 | 快乐路径见 Ruby 工具链场景 |
| PHP | `php` 存在且 Xdebug 可用时走包裹执行；`phpspy` 附加失败时回退到 Xdebug | 无，非法运行时目标即可触发拒绝 | 快乐路径见 PHP 工具链场景 |
| Native 与系统 | `strace`、`perf` 存在；`perf stat` 需 `paranoid` 允许，无权限时走拒绝分支 | 无，非法目标直接触发拒绝；拒绝分支断言 `permission_denied` / `attach_failed` | 覆盖见特权附加场景与原生工具链场景，短采样优先 |
| Native 调试 | `gcc`、`lldb` 与 Python `lldb` 模块存在；启动模式目标作为被跟踪子进程，无需附加权限 | 无，缺失目标构造器抛错，不存在二进制连接失败 | 覆盖见原生调试场景（启动、线程、栈、行断点、变量、求值） |

## 本轮新增原生与 Python 工具前置

| 能力 | 前置 | 缺件行为 |
| --- | --- | --- |
| `native.memcheck` | `valgrind` | 工具未找到，建议安装 valgrind |
| `native.callgrind` | `valgrind`、`callgrind_annotate` | 工具未找到，保留原始 callgrind 产物 |
| `native.massif` | `valgrind` | 工具未找到 |
| `native.drd` | `valgrind` | 高开销，需 `--allow-destructive --yes` |
| `native.gperftools` | `pprof`（gperftools）与已有 `.heap` 文件 | 工具未找到或提示先采集 `.heap` |
| `python.viztracer` | `viztracer`（`pip install viztracer`） | 工具未找到 |

以上能力已接入能力目录与分发；端到端场景尚未纳入，缺件时按通用原则跳过。

## P1 第一批工具前置

| 能力 | 前置 | 缺件行为 |
| --- | --- | --- |
| `benchmark.compare` | 两份可读的 BenchmarkResult JSON 或 JMH JSON | 文件不可读或格式不符时返回 `perf.invalid_input` / `perf.output_parse_error` |
| `profile.diff` | 两份 CpuProfile JSON 或 folded stacks 文本 | 空输入或无有效帧时返回 `perf.output_parse_error` |
| `symbolize` | folded stacks、可选未剥离二进制与 `addr2line` 家族 | 符号化器缺失时保留原地址并记录 degradation |
| `go.benchstat` | Go 工具链，包内存在 Benchmark 函数 | 工具未找到时建议安装 Go；无基准行时返回解析错误 |
| `node.prof` | `node`；`--file` 需既有 `--prof-process` 文本 | 工具未找到或 V8 日志缺失时结构化拒绝 |
| `ruby.callgrind` | `ruby` 与 `ruby-prof` | 工具未找到时回退 `ruby.cpu` |

## P1 第二批与平台工具前置

| 能力 | 前置 | 缺件行为 |
| --- | --- | --- |
| `python.memray` | `memray`（pip install memray） | 工具未找到时回退 `python.record`；JSON 形状漂移时返回 `perf.output_parse_error` |
| `python.tracemalloc` | `python3`（stdlib） | 包装命令失败时结构化拒绝；快照无分配点时返回解析错误 |
| `php.trace` | `php` 与 Xdebug，需 `--allow-destructive --yes` | 未启用扩展或无 `.xt` 产物时结构化拒绝 |
| `jvm.jmh` | 用户 JMH 基准工程或既有 JSON/CSV 结果 | 命令失败时返回 `perf.command_failed`；结果为空时返回解析错误 |
| `jvm.jfr.events` | JDK 14+（`jfr print --json`） | 无相关事件时返回 `perf.output_parse_error`；缺 `--file` 且无目标时拒绝 |
| `go.pprof.diff` | 两份 pprof -top 文本 / folded / CpuProfile JSON | 无法识别格式时返回 `perf.output_parse_error` |
| `node.heap.diff` | 两份 V8 `.heapsnapshot` | 截断或仅含 synthetic 节点时返回解析错误 |
| `dotnet.bench` | BenchmarkDotNet JSON 产物或基准命令 | 缺 `--file` 与 `--command` 时拒绝 |
| `dotnet.gcdump.diff` | 两份 JSON `.gcdump`（dotnet-gcdump collect） | 二进制或截断时返回 `perf.output_parse_error` |
| `dotnet.sos` | `.dmp` 转储与 dotnet-dump，需 consent | 缺 `--file` 时拒绝；analyze 失败时返回命令错误 |
| `dotnet.trace.providers` | dotnet-trace | 工具未找到时结构化拒绝 |
| `native.gprof` | gprof 文本报告，或 `gmon.out` + `-pg` 编译的二进制 | 缺 `--file` 时拒绝；非 flat profile 且无 `--binary` 时拒绝 |
| `native.perf.mem` / `native.perf.sched` | `perf` 且 `paranoid` 允许 | 无权限时走权限拒绝分支 |
| `native.eu-stack` / `native.pstack` | elfutils `eu-stack` / `pstack`(gstack) | 工具未找到时结构化拒绝 |
| `native.bpftrace` / `native.bcc` | `bpftrace` / bcc 工具目录，均需 consent | 工具未找到或 BPF 权限不足时结构化拒绝 |

## P2 in-process GC 采集器前置

| 能力 | 前置 | 缺件行为 |
| --- | --- | --- |
| `python.gc` | `python3`（stdlib gc 模块） | 包装命令失败时结构化拒绝；stderr 无 JSON 行或缺 `generations` 时返回 `perf.output_parse_error` |
| `go.gctrace` | Go 工具链编译或任意预构建 Go 二进制 | 进程在首个 GC 周期前结束导致无 gctrace 行时返回 `perf.output_parse_error`（建议降低 GOGC 或延长负载） |

## DAP 适配器调试协议（dotnet/ruby/php）与 LLDB 语言场景

| 场景 | 前置 | 缺件行为 |
| --- | --- | --- |
| dotnet 适配器托管 e2e | .NET SDK 与 netcoredbg，或 `DEBUGGER_E2E_DOTNET_ADAPTER` 注入完整启动命令 | 无 SDK 或适配器时整组 skip |
| ruby 适配器托管 e2e | `ruby` 与 debug.gem CLI（`rdbg`），或 `DEBUGGER_E2E_RUBY_ADAPTER` 注入命令 | 无 rdbg 时整组 skip |
| php 适配器托管 e2e | `DEBUGGER_E2E_PHP_ADAPTER` 注入完整启动命令 | 变量缺失或 php 不存在时整组 skip |
| LLDB swift / rust / objc e2e | `swiftc` / `rustc` / macOS `clang` | 对应编译器缺失时该组 skip |

适配器托管由 `adapterHosting` 配置驱动（command/env/port/waitFor，命令行支持
`{port}` 占位符）；连接失败与关闭回收在 `src/protocol/dap/hosting.ts` 统一处理。

## 守护进程与产物链

- 构建产物用例依赖 `npm run build` 后的 `dist/cli/index.js`，位于守护进程端到端目录。
- 探查类命令（列表、代理清单、健康检查、进程探查）无需目标，最快先行。
- 快照与检查命令需一个本机睡眠进程，无需提权，断言标准输出可解析、标准错误分离与退出码。
- 远程执行与产物拉取需真实守护进程套接字，产物只校验存在、字节大于零与哈希清单完整。
- 持续采样重点断言序列有序、取消清理完整、约束拒绝可识别，取消路径可重复执行。

## 渲染与火焰图

- 速度图转换无需外部渲染器，始终可断言。
- 火焰图 SVG 渲染需 `inferno` 或 `flamegraph.pl`，缺失时跳过真实渲染分支；注入式成功路径用临时伪渲染器覆盖形状断言。

## 已实际验证的工具清单

验证环境为本机非特权用户，初始限制为 `paranoid=2` 与 `ptrace_scope=1`，构建产物已存在。经提权补充安装后复验，结论按实际执行分支记录，便于后续对照环境差异。

| 工具 | 验证结论 | 对照说明 |
| --- | --- | --- |
| `go` | 正向通过 | 夹具可经 `go run` 启动并完成端点采样 |
| `python3`、`py-spy` | 正向与拒绝双分支通过 | 包裹执行无需附加，附加采样在同用户下通过，受限时走结构化拒绝 |
| `node` | 正向通过 | 启动剖析与日志解析无需附加，CDP 采样经本地检查端口完成 |
| JDK 全套（`jps`、`jmap`、`jstack`、`jstat`、`jcmd`、`jinfo`、`jstatd`） | 正向通过 | 发现、堆、线程、采样、标志查询与远端查询均完成 |
| `jattach` 2.2 | 正向通过 | 经 gitee 镜像源码编译安装后，`threaddump` / `jcmd` 真实输出通过；缺件时仍断言工具未找到 |
| 本地内存跟踪 | 双分支通过 | 启用 `-XX:NativeMemoryTracking=summary` 时解析真实分类（含 reserved/committed）；未启用时明确拒绝（`perf.command_failed`），不再静默空 |
| `rustc`、`valgrind`（DHAT/helgrind） | 正向通过 | 编译与分配跟踪完成；含数据竞争程序真实检出 `data-race`，干净程序零竞争 |
| `perf` | 双分支均验证 | 受限内核下断言权限拒绝，提权放行后回退采样正向通过 |
| `strace` | 双分支通过 | 具备时采样；`ptrace_scope=1` 受限时工具层直接抛 `permission_denied`（此前误报 `output_parse_error`），拒绝分支码值已收紧 |
| `gcc`、`addr2line`、`nm` | 正向通过 | 符号化管线完成；`native.cachegrind` 经解析器修复后正向通过（valgrind 3.25.1 新版 `cg_annotate` 分节格式此前无法解析，旧单测夹具未覆盖） |
| `ruby`（`stackprof`、`ruby-prof`、`memory_profiler`） | 正向通过 | 经包管理器补充后包裹执行完成；`rbspy` 缺失时对应用例跳过，负向常绿 |
| `php`（含 `xdebug`） | 正向通过 | 启用扩展后包裹执行与回退采样完成 |
| `gdb` | 拒绝分支通过 | `ptrace` 受限时抛 `permission_denied`（此前静默返回空数组）；缺件时报工具未找到 |
| `inferno` | 双分支通过 | 注入渲染器覆盖形状，包管理器拆分二进制经兼容包装后真实渲染通过 |
| `lldb` 23.1.5（含 Python 模块） | 正向通过 | 经包管理器安装后，启动模式断点命中、线程/栈/变量/求值真实输出通过；修复桥脚本多处新版 API 漂移（目标/监听/事件/帧/类型/求值） |
| `dotnet` 相关 | 缺件对照通过 | 快乐路径按约定跳过，负向路径常绿，需重型 SDK 故未安装 |
| 守护进程构建产物 | 正向通过 | 探查、快照、检查、历史与产物命令经已构建产物完成 |
