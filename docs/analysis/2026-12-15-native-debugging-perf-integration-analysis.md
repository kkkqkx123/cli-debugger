# 原生可执行文件调试与性能监控集成完整度分析

状态：**分析完成**（2026-12-15）
范围：聚焦“原生可执行文件”（C/C++/ObjC/Swift/Rust 等编译产物）的两条链路——
① 原生调试（`lldb` 协议）；② 原生性能监控（`src/perf` 的 native/rust 域）。
不评估 JVM/Go/Python/Node/dotnet/ruby/php 的完整度，仅在它们与通用能力交叉时顺带说明。
关联文档：`docs/perf/README.md`、`docs/lldb/usage.md`、`docs/lldb/advanced-features-guide.md`、
`docs/plan/active/2026-12-12-p1-high-frequency-tools-phased-design.md`、
配套计划：`docs/plan/active/2026-12-15-native-debugging-perf-completion-plan.md`。

## 一、范围与方法

- 以代码为准，逐层核对：协议接口（`DebugProtocol` / `ExtendedDebugProtocol`）→ 客户端实现（`LLDBClient`）→ Python bridge handler → CLI/SDK 暴露面；性能侧核对 catalog（能力目录）→ dispatch（分发）→ analyzer/profiler/tool/parser。
- 判定口径：
  - **已具备**：接口 + 实现 + 对外可达（CLI 或 SDK）闭环。
  - **有实现未暴露**：底层已有函数/解析器，但无 catalog 条目或 dispatch 分支，用户无法经 `dap perf run` / SDK 调用。
  - **缺失**：无实现。
  - **语义不符**：catalog 声明与真实行为不一致（如标 `runtimes:"all"` 但对 native 抛错）。
- 证据以 `路径:行号` 标注，均可在当前 `main` 分支复核。

## 二、总体结论

1. **原生调试（LLDB）基础闭环完整、进阶能力缺失**：连接/线程/栈/断点/变量/表达式/类型/符号/寄存器读已通；但原生调试最常用的 **watchpoint、内存读写、反汇编、指令级单步、寄存器写、信号策略** 全部缺失，属“能用但不完整”。另有一处**功能性 Bug**：表达式高级选项 `useDynamicTypes`/`tryAllThreads` 在 bridge 已实现，但客户端未透传，导致文档宣称的能力实际不生效。
2. **原生性能监控工具矩阵丰富但有“三层缺口”**：
   - **有实现未暴露**：`heaptrack`、`perf top`（live）、`ltrace`、`DHAT` 底层均已实现，却未接入能力目录/分发。
   - **语义不符**：`trace.run`、`thread.dump`、`thread.hang`、`mem.heap/histo/dump/diff` 标注 `runtimes:"all"`，但对 native 实际不支持或会抛错。
   - **工具缺失**：缺 `perf annotate`、`perf script/trace`、`rr`、跨平台采样（macOS `sample`/Windows ETW/WPR）、`jemalloc`（jeprof）、商业分析器（VTune/μProf）、`pahole/BTF`、NUMA 等。
3. **整体判断**：原生调试“可用但不完整”，原生性能“广覆盖但缺一致性收口与若干高频工具”。建议先修正确性/一致性问题，再补高频工具，最后做进阶与跨平台。

## 三、原生调试（LLDB）能力盘点

### 3.1 已具备能力

依据 `src/protocol/lldb/client.ts` 与 bridge handler 注册表（`src/protocol/lldb/scripts/lldb_bridge.py:105-166`）：

| 类别 | 能力 | 证据 |
|---|---|---|
| 生命周期 | connect / launch / attach(pid/name) / load core / detach | `connection.py:21-141` |
| 元数据 | version / capabilities / target info / target metadata / modules | `metadata.py`、`target_info.py`、`module.py` |
| 线程 | threads / threadState / 选择线程与栈帧 / 线程批量信息 | `thread.py`、`selection.py`、`batch.py` |
| 栈 | stack（含内联帧标记字段） | `stack.py` |
| 执行 | suspend / resume / stepInto / stepOver / stepOut | `execution.py` |
| 断点 | 行/地址/正则断点、条件断点、ignoreCount、异常断点、启停、位置列表 | `breakpoints.py`、`client.ts:287-418` |
| 变量 | locals / fields / getVariableByPath / expandVariable | `variable.py`、`client.ts:422-486` |
| 表达式 | eval（含 timeout/unwindOnError/ignoreBreakpoints） | `expression.py`、`client.ts:815-839` |
| 类型/符号 | getTypeInfo / getSymbol（模糊匹配） | `type.py`、`module.py` |
| 寄存器 | registers（只读） | `register.py`、`client.ts:527-537` |
| 进程 IO | putStdin / getStdout / getStderr（轮询） | `io.py` |

### 3.2 缺口清单

| 编号 | 优先级 | 缺口 | 说明 / 证据 | 影响 |
|---|---|---|---|---|
| D-01 | **P0** | Watchpoint（硬件观察点） | 全目录无 `setWatchpoint`/handler；`types.ts:44-54` 的 `stopReason` 虽含 `watchpoint`，但无法设置 | 无法监控变量/内存改写，排查“野写/越界写”困难 |
| D-02 | **P0** | 内存读写 | 无 `ReadMemory/WriteMemory` handler，无法按地址查看/修改内存 | 无法查看缓冲区、无法打补丁、无法验证布局 |
| D-03 | **P0** | 反汇编 | 无 `ReadInstructions`/`GetDisassembly` | 无法做源码↔汇编映射，崩溃/优化代码定位难 |
| D-04 | **P0** | 指令级单步（si/ni） | 仅源码级 step（`client.ts:270-283`） | 无调试信息或汇编级分析时不可用 |
| D-05 | **P1** | 寄存器写（改 PC 等） | 仅 `registers` 读（`client.ts:527`） | 无法改变执行流、无法跳过/重放指令 |
| D-06 | **P1** | 信号处理策略 | 无 `signal handle stop/pass/notify/ignore` | 崩溃/信号场景会被默认中断，体验差 |
| D-07 | **P1** | 表达式选项未接线（Bug） | `expression.py:30-31` 支持 `useDynamicTypes`/`tryAllThreads`，但 `client.ts:815-839` 的 `eval()` 只透传 3 个选项，**这两个被丢弃**；`docs/lldb/advanced-features-guide.md` 却宣称支持 | 多态/模板对象求值、跨线程求值实际不生效，文档与实现不符 |
| D-08 | **P2** | core dump 保存 | 只能 `LoadCore` 加载，无 `SaveCore` | 无法固化线上崩溃现场 |
| D-09 | **P2** | 断点命令/日志点/命中自动继续 | 无 `SBBreakpoint.SetCommandLineCommands` 类能力（DAP 有日志点） | 原生侧无法“打日志不打断点” |
| D-10 | **P2** | run-to（运行到地址/行） | DLV/DAP 有 `continue --to`，LLDB 无 | 大循环/长流程跳转不便 |

### 3.3 暴露层缺口

- `LLDBClient` 已实现 `registers`、`getModules`、`getVariableByPath`、`getTypeInfo`、`getSymbol`、`expandVariable`、`getBreakpointLocations` 等方法，但 **CLI 仅暴露了 `eval`**（`src/cli/commands/inspection.ts:161`），SDK 也未包装这些扩展能力。用户只能通过底层对象访问。
- `capabilities()`（`src/protocol/lldb/client.ts:204-221`）为静态写死（含 `supportsStreaming:false`），未反映真实支持的扩展能力；`Capabilities` 结构（`src/types/metadata.ts:15-30`）也缺少 watchpoint/memory/disassembly 等标志位，不利于上层做能力探测与降级。
- `FeatureNames`（`src/protocol/extended.ts:226-238`）尚无 watchpoint/memory/disassembly 相关特性枚举，新增能力时需同步登记，供 `supportsFeature` 判定。

## 四、原生性能监控（perf/native）能力盘点

### 4.1 已暴露且对 native 有效的能力

依据 `src/perf/catalog/entries.ts:948-1182`、`dispatch.ts:760-921`、`runtime/native.ts`、`runtime/rust.ts`：

| 类别 | 能力 | 工具 | 结果类型 |
|---|---|---|---|
| CPU | `cpu.profile` | perf record/report（`-g` 折叠栈，可 `--symbolize`） | CpuProfile |
| CPU | `cpu.stat` | perf stat | PerfStat |
| CPU | `cpu.offcpu` | perf record（sched_switch） | OffCpuProfile |
| CPU | `cpu.c2c` | perf c2c | C2cProfile |
| 内存 | `mem.profile` | valgrind massif | MemoryProfile |
| IO/系统 | `io.profile` / `syscall.summary` / `system.snapshot` | /proc io、strace -c、proc+cgroup | 对应类型 |
| 诊断 | `checkup` / `baseline` / `doctor` / `diagnose` | 组合 | 报告 |
| 可视化 | `flame.render` / `speedscope.convert` | 自研 SVG/speedscope | — |
| 内存检查 | `native.memcheck` | valgrind memcheck | NativeMemoryCheckResult |
| 调用图 | `native.callgrind` / `native.cachegrind` | valgrind + annotate | CallProfile |
| 内存曲线 | `native.massif` | valgrind massif | MemoryProfile |
| 竞态 | `native.helgrind` / `native.drd` | valgrind | LockProfile / LockAnalysisResult |
| 堆剖析 | `native.gperftools` | gperftools pprof | MemoryProfile |
| 符号 | `native.symbols` | perf + addr2line 系列 | SymbolQuality |
| 栈转储 | `native.gdbstack` / `native.eu-stack` / `native.pstack` | gdb / eu-stack / pstack | string[] / ThreadDump |
| gprof | `native.gprof` | gprof | CallProfile |
| perf 数据 | `native.perf.mem` / `native.perf.sched` | perf mem / perf sched | CpuProfile / SchedulerAnalysis |
| eBPF | `native.bpftrace` / `native.bcc` | bpftrace / bcc（需 consent） | CommandResult |
| Rust | `rust.cpu` / `rust.heap` / `rust.flame` / `rust.bench` | pprof-rs / cargo flamegraph / criterion | 对应类型 |

符号化链路完整：`addr2line` / `llvm-symbolizer` / `eu-addr2line` + `debuginfod`（`src/perf/analysis/native/index.ts:490-905`）。

### 4.2 有实现但未暴露为能力

| 编号 | 底层实现 | 位置 | 现状 | 建议 |
|---|---|---|---|---|
| P-01 | `MemoryAnalyzer.heaptrack()` | `src/perf/analysis/memory.ts:70-100` | 工具 `runHeaptrack` + `heaptrack_print` + `parseHeaptrack` 齐全，但无 catalog/ dispatch | 新增 `native.heaptrack` 能力 |
| P-02 | `CpuProfiler.liveTop()`（perf top 可取消句柄） | `src/perf/analysis/cpu.ts:129` | 无任何 CLI/dispatch 引用（疑似死代码） | 接入为 `native.perf.top` 或 watch 实时视图 |
| P-03 | `SyscallTracer.librarySummary()`（ltrace） | `src/perf/analysis/syscall.ts:70`、`src/perf/tools/syscall.ts:119-147` | catalog 仅 `syscall.summary`（strace），无 ltrace | 新增 `syscall.library`（ltrace -c） |
| P-04 | `RustProfiler.dhat()` | `src/perf/profilers/rust.ts:220-238`、`parsers/native/dhat.ts` | 仅隐式挂在 rust memory 的 command 分支，无独立能力名 | 新增 `native.dhat`（或 `rust.dhat`） |

### 4.3 标注 `runtimes:"all"` 但对 native 实际不支持（语义不符）

| 编号 | 能力 | 真实行为 | 证据 | 建议 |
|---|---|---|---|---|
| C-01 | `trace.run` | 仅 Go（`GoTraceProfiler`），native 会误按 Go trace 处理 | `src/perf/compose/trace-analysis.ts:15-26` | 修正为 `runtimes:["go","jvm"]`，或补 native `perf trace` 分支 |
| C-02 | `thread.dump` | 仅 JVM（`ensureJvmTarget`），native 报错 | `src/perf/analysis/threads.ts:43-47` | native 改走 `eu-stack`/`pstack` 分支，或收窄 runtimes |
| C-03 | `thread.hang` | 仅 JVM/Go/Python，native 抛 `InvalidTarget` | `src/perf/compose/hang.ts:79-138` | 补 native 多次 `eu-stack` 采样分支，或收窄 runtimes |
| C-04 | `mem.heap/histo/dump/diff` | 基于 JVM 堆直方图，native 不可用 | `src/perf/analysis/heap.ts` 为 JVM 实现 | 收窄 runtimes；native 内存改用 massif/heaptrack |

> 说明：`thread.lock` 对 native 部分可用（`--tool helgrind/drd/perf-lock`），不在此列问题，但文档应明确“需 `--command` 包装或 perf lock 权限”。

### 4.4 尚未实现的工具/能力（需补充）

| 编号 | 优先级 | 应补 | 理由 |
|---|---|---|---|
| P-05 | **P1** | `perf annotate`（源码/汇编级热点注释） | perf 最核心的归因手段，当前完全没有 |
| P-06 | **P1** | `perf script` / `perf trace`（样本导出、syscall 时间线） | 现仅有 strace `-c` 汇总，缺 perf 原生追踪与后处理 |
| P-07 | **P2** | `rr`（record & replay，时间旅行调试） | 与原生调试强相关，缺失 |
| P-08 | **P2** | 跨平台原生采样：macOS `sample`/`spindown`，Windows WPR/ETW | `tools/perf.ts:47-56` 明确 perf 仅 Linux；macOS/Windows 无原生采样器 |
| P-09 | **P2** | `jemalloc` profiling（`jeprof` / `MALLOC_CONF`） | 当前仅 tcmalloc（gperftools） |
| P-10 | **P2** | Intel VTune / AMD μProf 集成（external 导入） | 微架构级事件分析 |
| P-11 | **P2** | `pahole`/BTF 结构体布局与 cache line 分析；NUMA（numastat） | 内存布局命中、NUMA 归因 |
| P-12 | **P2** | core 保存（gcore/`SaveCore`）+ 离线分析闭环 | 与 LLDB core 加载配合，固化现场 |

## 五、任务清单（可勾选）

> 编号规则：`D`=调试（LLDB），`P`=性能（perf/native），`C`=一致性/横切。

### 调试侧（LLDB）

- [ ] **D-01（P0）** 新增 Watchpoint：`setWatchpoint/watchpoints/removeWatchpoint`，bridge 新增 `watchpoint.py` handler，`lldb_bridge.py` 注册，`client.ts` + `types.ts` + `extended.ts(FeatureNames)` 暴露。
- [ ] **D-02（P0）** 新增内存读写：`readMemory(address,size,fmt)`、`writeMemory(address,data)`，bridge `memory.py`，CLI `inspect memory` 子命令。
- [ ] **D-03（P0）** 新增反汇编：`disassemble({start,end,count,frame})`，bridge `disassemble.py`，CLI `inspect disassemble`。
- [ ] **D-04（P0）** 新增指令级单步：`stepInstruction(threadId, count)`，bridge `execution.py` 扩展，CLI `step --instruction`。
- [ ] **D-05（P1）** 新增寄存器写：`writeRegister(threadId,frame,reg,value)`。
- [ ] **D-06（P1）** 新增信号策略：`signalPolicy(signal, action)`（stop/pass/notify/ignore），bridge `signal.py`。
- [ ] **D-07（P1）** 修复 eval 选项透传：`client.ts:815-839` 补 `useDynamicTypes`/`tryAllThreads`，并校订 `extended.ts EvalOptions` 与文档。
- [ ] **D-08（P2）** 新增 core 保存：`saveCore(path)`（`SBProcess.SaveCore`）。
- [ ] **D-09（P2）** 断点命令/日志点：`addLogpoint` / 断点 auto-continue（`SetCommandLineCommands`）。
- [ ] **D-10（P2）** run-to：`runTo({location|address})`。
- [ ] **D-11（P2）** 暴露层补齐：CLI 增加 `registers/modules/var-path/typeinfo/symbol` 命令，SDK `Debugger` 包装同能力；`capabilities()` 反映真实特性。

### 性能侧（perf/native）

- [ ] **P-01（P0）** 接入 `native.heaptrack`（catalog + recipe + dispatch + 文档）。
- [ ] **P-02（P0）** 接入 `perf top` live（`native.perf.top` 或 watch 视图）。
- [ ] **P-03（P0）** 接入 `ltrace`（`syscall.library`）。
- [ ] **P-04（P1）** 接入独立 `DHAT` 能力。
- [ ] **P-05（P1）** 新增 `perf annotate`（`native.annotate`）。
- [ ] **P-06（P1）** 新增 `perf script`/`perf trace`（`native.perf.script` / `native.perf.trace`）。
- [ ] **C-01~C-04（P1）** 修正 `trace.run`/`thread.dump`/`thread.hang`/`mem.*` 的 native 语义：或补 native 分支，或收窄 `runtimes` 并更新 `REMOTE_SUPPORT`/文档。

### 进阶/可选

- [ ] **P-07（P2）** `rr` record & replay 集成（外部工具 + 导入分析）。
- [ ] **P-08（P2）** 跨平台采样：macOS `sample`/`spindown`、Windows WPR/ETW。
- [ ] **P-09（P2）** `jemalloc` jeprof。
- [ ] **P-10（P2）** VTune / μProf external 导入。
- [ ] **P-11（P2）** `pahole`/BTF、NUMA 分析。
- [ ] **P-12（P2）** gcore/core 保存与离线闭环。

## 六、关键证据索引

| 主题 | 位置 |
|---|---|
| LLDB client 主实现 | `src/protocol/lldb/client.ts` |
| LLDB bridge handler 注册 | `src/protocol/lldb/scripts/lldb_bridge.py:105-166` |
| LLDB handler 目录（无 watchpoint/memory/disassemble） | `src/protocol/lldb/scripts/handlers/` |
| eval 选项丢失 | `client.ts:815-839` vs `handlers/expression.py:30-31` |
| capabilities 静态写死 | `client.ts:204-221`、`src/types/metadata.ts:15-30` |
| FeatureNames 扩展枚举 | `src/protocol/extended.ts:226-238` |
| perf 能力目录（native 段） | `src/perf/catalog/entries.ts:948-1182` |
| perf 分发（native 段） | `src/perf/dispatch.ts:760-921` |
| 远端支持矩阵 | `src/perf/dispatch.ts:87-188` |
| heaptrack 未暴露 | `src/perf/analysis/memory.ts:70-100` |
| perf top 未暴露 | `src/perf/analysis/cpu.ts:129` |
| ltrace 未暴露 | `src/perf/analysis/syscall.ts`、`src/perf/tools/syscall.ts:119-147` |
| DHAT | `src/perf/profilers/rust.ts:220-238` |
| trace.run 仅 Go | `src/perf/compose/trace-analysis.ts:15-26` |
| thread.dump 仅 JVM | `src/perf/analysis/threads.ts:43-47` |
| thread.hang 不支持 native | `src/perf/compose/hang.ts:79-138` |
| perf 仅 Linux | `src/perf/tools/perf.ts:47-56` |
| rust runtime（pprof-rs / dhat） | `src/perf/runtime/rust.ts:10-35` |
