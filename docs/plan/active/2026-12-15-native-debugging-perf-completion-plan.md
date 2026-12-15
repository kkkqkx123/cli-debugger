# 原生调试与性能监控补充分阶段实施计划

状态：**草案（待评审）**（2026-12-15）
范围：只补齐 `docs/analysis/2026-12-15-native-debugging-perf-integration-analysis.md` 中列出的原生（native）缺口。
不新增语言运行时，不新增调试协议族（继续沿用 `lldb` 协议与 `perf/native` 域）。
关联文档：`docs/analysis/2026-12-15-native-debugging-perf-integration-analysis.md`、
`docs/perf/README.md`、`docs/lldb/usage.md`、`docs/lldb/advanced-features-guide.md`、
`docs/guides/errors.md`。

## 一、目标与边界

### 1.1 目标

1. 消除原生调试的 P0 能力空洞（watchpoint / 内存读写 / 反汇编 / 指令级单步），使 LLDB 达到“可完整调试原生可执行文件”的闭环。
2. 修复已知正确性缺陷（eval 选项透传、capabilities 失真），消除文档与实现漂移。
3. 把“底层已实现但未暴露”的 perf 工具（heaptrack / perf top / ltrace / DHAT）接入能力目录，消除实现与契约的漂移。
4. 修正 `runtimes:"all"` 但对 native 实际不支持的语义不一致。
5. 按需补充高频原生性能工具（perf annotate / perf script / perf trace），并为进阶工具（rr、跨平台、商业分析器）预留 external 接入边界。

### 1.2 非目标

- 不引入 GDB 调试入口、不引入新的 native 调试协议（继续用 `lldb`；通用 DAP 适配器不在此计划）。
- 不做 GUI，不在仓库内安装第三方工具；缺件仍返回 `perf.tool_not_found` 与 `fallback`。
- 不改变既有能力名称、参数语义与既有输出字段；新增字段一律可选。
- 不把商业/平台工具做成内置采集器；只做 `external` 探测与产物导入。
- 不改动非原生运行时（JVM/Go/Python/Node/dotnet/ruby/php）的既有行为。

## 二、阶段划分

| 阶段 | 主题 | 覆盖任务 | 依赖 | 风险 |
| --- | --- | --- | --- | --- |
| Phase 0 | 正确性/一致性收口 | D-07、capabilities 修正、C-01~C-04（先收窄语义） | 无 | 低 |
| Phase 1 | 原生调试 P0 补齐 | D-01、D-02、D-03、D-04 | Phase 0 | 中 |
| Phase 2 | 原生调试 P1/P2 | D-05、D-06、D-08、D-09、D-10、D-11 | Phase 1 | 中 |
| Phase 3 | perf 已实现未暴露接入 | P-01、P-02、P-03、P-04 | Phase 0 | 低 |
| Phase 4 | perf 新增高频工具 | P-05、P-06 | Phase 3 | 中 |
| Phase 5 | native 语义补全分支（可选） | C-01~C-04 的 native 实现 | Phase 3 | 中 |
| Phase 6 | 进阶/可选工具（external） | P-07~P-12 | Phase 4 | 中高 |

实施约束：

- 调试线（Phase 1→2）与性能线（Phase 3→4）可并行推进，但每个 Phase 必须自带：实现 + 单测 + 文档 + 一次性通过 `npm run typecheck && npm run lint && npm test` 后才可进入下一阶段。
- Phase 0 为强前置：先修正确性再扩面，避免“在错误的契约上继续堆功能”。
- 采用 TDD：接口契约先落测试（对 bridge 协议、catalog 一致性、dispatch 负向路径），再补实现。
- 频繁提交：每个 Phase 至少一个独立 commit；Phase 1 内部按 D-01/02/03/04 四个小提交，便于回滚。

## 三、Phase 0：正确性/一致性收口

### 3.1 D-07 eval 选项透传修复（P1）

目标：让 `eval` 的 `useDynamicTypes` / `tryAllThreads` 真正生效，与 `docs/lldb/advanced-features-guide.md` 对齐。

改动文件：

- `src/protocol/lldb/client.ts:815-839`：`eval()` 组装 `lldbOptions` 时补 `useDynamicTypes`、`tryAllThreads`。
- `src/protocol/extended.ts`：`EvalOptions` 若缺字段则补齐。
- 文档：`docs/lldb/advanced-features-guide.md` 复核示例与实际一致。

接口契约（英文，保持现有签名）：

```ts
const lldbOptions: LLDBEvalOptions = {
  timeout: options?.timeout,
  unwindOnError: options?.unwindOnError,
  ignoreBreakpoints: options?.ignoreBreakpoints,
  useDynamicTypes: options?.useDynamicTypes,
  tryAllThreads: options?.tryAllThreads,
};
```

测试：

- 单测：`src/protocol/lldb/__tests__/client.test.ts` 断言 bridge 收到完整 options。
- e2e：`tests/e2e/scenarios/native/` 增加多态/模板求值场景（有工具链才跑，缺件 skip）。

验收：unit 覆盖 options 透传；bridge 侧 `expression.py` 无需改动即可生效。

### 3.2 capabilities 失真修正

目标：`LLDBClient.capabilities()` 反映真实特性，供上层探测/降级。

改动文件：

- `src/protocol/lldb/client.ts:204-221`：依据实际支持填充。
- `src/types/metadata.ts:15-30`：`Capabilities` 可选新增 `supportsWatchpoint`、`supportsMemory`、`supportsDisassemble`、`supportsInstructionStep`、`supportsRegisterWrite`（全部可选，避免破坏其他协议）。

验收：类型检查通过；其他协议不因新增可选字段而改动。

### 3.3 C-01~C-04 native 语义收窄（先收窄，Phase 5 再补实现）

目标：先让 catalog 如实描述，避免 native 目标被误导。

改动文件：

- `src/perf/catalog/entries.ts`：`trace.run` 改 `runtimes:["go","jvm"]`；`thread.dump` 改 `["jvm"]`；`thread.hang` 改 `["jvm","go","python"]`；`mem.heap/histo/dump/diff` 若基于 JVM 堆则收窄。
- `src/perf/dispatch.ts:87-188`：同步 `REMOTE_SUPPORT`（如无变化则确认）。
- 文档：`docs/perf/README.md` 明确各能力的 runtime 适用范围。

测试：`src/perf/catalog/__tests__/catalog.test.ts`、`src/perf/__tests__/dispatch*.test.ts` 断言 runtime 约束；新增用例断言 native 目标对收窄能力返回明确 `PerfError` 而非误跑。

验收：`dap perf list` 显示的 runtimes 与真实一致。

## 四、Phase 1：原生调试 P0 补齐

统一约定：每项能力均需 (a) 新增/扩展 Python handler；(b) 在 `lldb_bridge.py:105-166` 注册；(c) `types.ts` 增加类型；(d) `client.ts` 增加方法；(e) `extended.ts` 增加 `FeatureNames` 枚举与 `supportsFeature` 分支；(f) CLI 命令；(g) 单测 + e2e。

### 4.1 D-01 Watchpoint

- 新增 `src/protocol/lldb/scripts/handlers/watchpoint.py`：`handle_set_watchpoint`（`SBTarget.WatchAddress(size, read, write)` / `SBValue.Watch`）、`handle_watchpoints`、`handle_remove_watchpoint`。
- `types.ts` 增加 `LLDBWatchpoint`。
- `client.ts` 增加 `setWatchpoint({address|varPath, size, read, write})`、`watchpoints()`、`removeWatchpoint(id)`。
- CLI：`break watch add/remove/list`（或 `inspect watch`）。
- 验收：e2e 场景验证“变量被写入命中 watchpoint 并停下”。

### 4.2 D-02 内存读写

- 新增 `handlers/memory.py`：`handle_read_memory`（`SBProcess.ReadMemory`）、`handle_write_memory`（`SBProcess.WriteMemory`），支持格式 `x/b|h|w|g`、字符串、字节数组。
- `client.ts`：`readMemory(address, size, format?)`、`writeMemory(address, data)`。
- CLI：`inspect memory read <addr> --size N [--format]`、`inspect memory write <addr> <data>`。
- 安全：写内存标记为高风险，CLI 需显式 `--yes` 或配置开关（对齐 perf 的 destructive 语义）。
- 验收：e2e 读回已修改内存；错误地址返回结构化 `APIError`。

### 4.3 D-03 反汇编

- 新增 `handlers/disassemble.py`：`SBFrame.GetDisassembly` / `SBTarget.ReadInstructions(start, count)`，返回地址、字节、助记符、符号化操作数、源行映射。
- `client.ts`：`disassemble({threadId?, frameIndex?, start?, end?, count?})`。
- CLI：`inspect disassemble [--frame N] [--count N]`。
- 验收：e2e 在断点处输出非空指令列表，含源行。

### 4.4 D-04 指令级单步

- `handlers/execution.py` 扩展：`handle_step_instruction`（`SBThread.StepInstruction(stepOver)` / `SBFrame` 级）。
- `client.ts`：`stepInstruction(threadId, { count?, over? })`。
- CLI：`step --instruction [--count N]`（复用现有 step 命令族）。
- 验收：e2e 单指令步进后 PC 前进一条指令；`step --instruction --count 3` 前进三条。

## 五、Phase 2：原生调试 P1/P2

- **D-05 寄存器写**：`handlers/register.py` 增 `handle_write_register`（`SBFrame.SetPC` / register value write）；`client.ts writeRegister(...)`；高风险需确认。
- **D-06 信号策略**：新增 `handlers/signal.py`：`handle_signal_policy`（对目标信号设置 stop/pass/notify/ignore）；`client.ts signalPolicy(signal, action)`。
- **D-08 core 保存**：`handlers/process_info.py` 增 `handle_save_core`（`SBProcess.SaveCore`）；`client.ts saveCore(path)`。
- **D-09 断点命令/日志点**：`handlers/breakpoint.py` 增断点 `SetCommandLineCommands` 与 auto-continue；`client.ts addLogpoint({location,message})`，命中渲染并自动继续。
- **D-10 run-to**：`handlers/execution.py` 增 `handle_run_to`（临时断点 + continue 直到命中/超时）；`client.ts runTo({location|address, timeout})`。
- **D-11 暴露层补齐**：`src/cli/commands/` 增加 `registers`、`modules`、`var-path`、`typeinfo`、`symbol` 命令；SDK `Debugger` 包装同名方法；`capabilities()` 与 `FeatureNames` 同步。

验收（Phase 2 整体）：原生 e2e 覆盖 watchpoint+memory+disassembly+instruction-step 的组合调试脚本；`npm run typecheck && lint && test` 全绿。

## 六、Phase 3：perf 已实现未暴露能力接入

统一约定：每项在 `catalog/entries.ts` 增条目、`recipes.ts` 增配方、`dispatch.ts` 增 case、`REMOTE_SUPPORT` 增声明、补解析/执行器复用、补单测与文档。

### 6.1 P-01 `native.heaptrack`

- 复用 `src/perf/analysis/memory.ts:70-100` 与 `parsers/native/heaptrack.ts`。
- catalog：`group:"memory"`、`runtimes:["native"]`、`requires:["heaptrack"]`、`fallback:"native.massif"`、`outputKind:"MemoryProfile"`、`options:[--command]`。
- dispatch：`case "native.heaptrack"` → `analyzer.memory.heaptrack(command)`。

### 6.2 P-02 `native.perf.top`

- 复用 `src/perf/analysis/cpu.ts:129` 的 `liveTop`。
- 设计：作为 watch/连续观测能力或一次性短窗口 top；需考虑可取消句柄与 CLI 交互（`--duration` 到时取消）。
- 若短期不接 CLI，则至少在 SDK/analyzer 暴露并加单测，避免死代码。

### 6.3 P-03 `syscall.library`（ltrace）

- 复用 `src/perf/analysis/syscall.ts:70` + `tools/syscall.ts:119-147`。
- catalog：`runtimes:"all"`（native 重点）、`requires:["ltrace"]`、`outputKind:"SyscallSummary"`（或新增 `LibraryCallSummary`）。
- dispatch：`case "syscall.library"` → `analyzer.syscall.librarySummary(t, ...)`。

### 6.4 P-04 `native.dhat`

- 复用 `src/perf/profilers/rust.ts:220-238` + `parsers/native/dhat.ts`。
- catalog：`runtimes:["rust","native"]`、`requires:["valgrind"]`、`outputKind:"MemoryProfile"`、`options:[--command]`。
- dispatch：`case "native.dhat"`。

验收：`dap perf list` 出现 4 个新能力；`catalog ↔ recipes ↔ dispatch` 一致性单测通过；缺件返回 `tool_not_found`。

## 七、Phase 4：perf 新增高频工具

### 7.1 P-05 `native.annotate`（perf annotate）

- 新增 `tools/perf.ts` 的 `runPerfAnnotate(dataFile|pid, {symbol})` 与 `parsers/native/perf-annotate.ts`（解析源码/汇编级百分比）。
- catalog：`runtimes:["native"]`、`requires:["perf","debug symbol"]`、`outputKind` 新增（如 `AnnotateResult`，需登记 `PERF_RESULT_KINDS`）。
- dispatch + `REMOTE_SUPPORT`（`runner:true, artifacts:true`）。
- 结果：定位到“某函数内哪条指令/哪行占比最高”。

### 7.2 P-06 `native.perf.script` / `native.perf.trace`

- `native.perf.script`：对 `perf.data` 执行 `perf script` 导出样本，支持折叠栈/原始事件两种输出，供 `flame.render` 复用。
- `native.perf.trace`：`perf trace` 生成 syscall 时间线（区别于 strace 汇总）。
- 二者均需 `requires:["perf"]`、`PERF_RESULT_KINDS` 登记、负向单测。

验收：新增 3 个能力；e2e（有 perf 权限才跑）产出非空解析结果；`build/typecheck/lint/test` 全绿。

## 八、Phase 5（可选）：native 语义补全分支

若评审决定“补实现”而非仅收窄：

- `thread.dump`：native 走 `eu-stack`/`pstack`，聚合为 `ThreadDump`（复用 `parsers/native/stack-dump.ts`）。
- `thread.hang`：native 多次 `eu-stack` 采样 + 栈指纹比对判定卡死。
- `mem.diff`：native 用 massif/heaptrack 两次快照做增长对比。
- `trace.run`：native 用 `perf trace` 时间线替代（与 P-06 合并）。
- 同步把 catalog 的 runtimes 重新放开，并更新 `REMOTE_SUPPORT`。

验收：native 目标可跑上述通用能力；与 Phase 0 的收窄不冲突（以最终实现为准更新 catalog）。

## 九、Phase 6（可选）：进阶/外部工具

| 任务 | 接入方式 | 说明 |
| --- | --- | --- |
| P-07 `rr` | external + 产物导入 | record/replay，接入 `rr record` / `rr replay` 的 gdb 会话（可复用 lldb/gdb 栈解析） |
| P-08 跨平台采样 | external | macOS `sample`/`spindown`、Windows WPR/ETW；在 `tools/` 增对应 runner，`platforms` 标注 |
| P-09 jemalloc | external | `MALLOC_CONF=prof` + `jeprof`，复用 `parseHeaptrack`/pprof 文本解析 |
| P-10 VTune/μProf | external | 导入 CSV/报告，仅解析不改采集 |
| P-11 pahole/NUMA | external | `pahole` 结构体布局；`numastat`/`numactl` NUMA 归因 |
| P-12 core 闭环 | 调试+性能联动 | gcore/`SaveCore` 保存，LLDB core 加载离线分析 |

约束：全部 `external` 模式，缺件降级；不内置下载安装。

## 十、测试与验收策略

- **单元测试**：`src/**/__tests__`。
  - LLDB：`src/protocol/lldb/__tests__/`（client/bridge/protocol/types）。
  - perf：`src/perf/__tests__/`（dispatch、catalog、recipes、provider）、`src/perf/tools/__tests__/`、`src/perf/parsers/__tests__/`。
- **一致性守护**：新增/调整能力必须同时更新 catalog、recipes、dispatch、`REMOTE_SUPPORT`，并由既有一致性单测（`catalog.test.ts`、`dispatch*.test.ts`、`tool-registration.test.ts`）守护。
- **e2e**：`tests/e2e/scenarios/native/`（LLDB 组合调试）、`tests/e2e/scenarios/perf/`（native 工具链，探测优先、缺件 skip）。运行 `npm run test:e2e`。
- **门禁**：每个 Phase 完成需通过 `npm run typecheck && npm run lint && npm test`；涉及 e2e 的阶段额外跑对应 `test:e2e`。

## 十一、风险与依赖

- **LLDB 版本差异**：`WatchAddress`/`SaveCore`/`StepInstruction` 等 API 在不同 LLDB 版本存在差异，需在 bridge 侧做能力探测与降级，并记录最低版本要求（更新 `docs/lldb/usage.md`）。
- **ptrace/Yama 限制**：attach 类能力受 `kernel.yama.ptrace_scope` 与权限约束，错误需映射为 `PermissionDenied` 并给建议（复用 `tools/ptrace.ts` 风格）。
- **perf 权限**：`perf_event_paranoid` 限制采样，沿用 `checkPerfAvailable` 引导。
- **高风险操作**：写内存/写寄存器/core 保存/`bpftrace`/`bcc` 等需 consent，对齐现有 `allowDestructive` + `--yes` 语义与退出码。
- **契约稳定性**：新增字段一律可选，避免破坏其他协议与其他运行时；`outputKind` 新值需登记 `PERF_RESULT_KINDS`。

## 十二、提交节点建议

| 顺序 | 提交 | 内容 |
| --- | --- | --- |
| 1 | `fix(lldb): pass through eval options and true capabilities` | Phase 0 的 D-07 + capabilities |
| 2 | `fix(perf): narrow capability runtimes to actual native support` | Phase 0 的 C-01~C-04 |
| 3-6 | `feat(lldb): watchpoint / memory / disassemble / instruction-step`（各一提交） | Phase 1 |
| 7-12 | `feat(lldb): register-write / signal / core-save / logpoint / run-to / cli-exposure` | Phase 2 |
| 13-16 | `feat(perf): expose heaptrack / perf-top / ltrace / dhat` | Phase 3 |
| 17+ | `feat(perf): perf annotate / script / trace` | Phase 4 |

评审通过后，将本文件从 `active/` 移至归档并更新状态行。
