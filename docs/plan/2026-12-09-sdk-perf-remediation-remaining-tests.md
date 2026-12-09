# SDK 性能集成整改 — 后续测试说明（交付测试清单）

日期：2026-12-09
配套方案：`docs/plan/2026-12-09-sdk-perf-integration-remediation.md`
用途：本文件说明本次代码修改后**需要由使用者补充/执行的测试**。本会话已完成 `typecheck`、`lint`、全量单元测试（167 文件 / 2011 通过 / 3 跳过）验证；下列为需要真实工具链 / 远端环境 / 额外用例才能覆盖的部分。

---

## 0. 本次已完成并通过的验证

| 命令 | 结果 |
| ---- | ---- |
| `npm run typecheck` | 通过 |
| `npm run lint` | 通过（无告警） |
| `npm test`（全量单测） | 167 文件 / 2011 通过 / 3 跳过 |

已落地并可被现有单测覆盖的修改：T1 事件补全、T2 dispatch 分发器、T3 `PerfClient.run`、T4 远程诚实化守卫、T5 文档、T8 CLI 复用 dispatch、T11 watch SSH 诚实化、T7 runner 注入（工具/分析/主要 profiler/analyzer/cpu.profile）。

---

## 1. 需要补充的单元测试（无需真实工具链）

### 1.1 PerfClient.run 全能力冒烟（推荐优先级 高）
- 位置：`src/sdk/perf/__tests__/perf-sdk.test.ts`
- 思路：用 `vi.spyOn(perf.analyzer.<lang>, "<method>")` 打桩，遍历 `perf.capabilities()` 中 `implemented === true` 的能力，逐一调用 `perf.run(name, target, options)`，断言：
  - 不抛 `NotImplemented`（即 dispatch 覆盖了全部 catalog 能力）；
  - 对应的 analyzer 方法被调用；
  - 事件系统收到 `profile` 事件。
- 目的：确保 `dispatchPerfCapability` 的 67+ 能力与 catalog 的 `implemented` 标记一致（防止漏迁 case）。

### 1.2 dispatch 默认值与 CLI 一致性
- 位置：`src/perf/__tests__/dispatch.test.ts`（已存在，扩充）
- 建议对每个含默认时长的能力断言默认值（cpu.profile=8000、gc.sample=10000、gc.jfr=15000、mem.profile=10000、python.record=8000、ruby.cpu=8000、node.cpu=8000 等），锁定与 CLI 行为一致。
- 目的：T8 重构后 CLI 与 SDK 共用 dispatch，默认值必须与历史 CLI 一致，避免行为漂移。

### 1.3 CLI run 契约测试
- 位置：建议新增 `src/cli/__tests__/perf-run-dispatch.test.ts`
- 思路：mock `createAnalyzer` 与 `resolveTarget`，验证 `dap perf run <cap>` 经 `toDispatchOptions` 映射后传给 `dispatchPerfCapability` 的参数正确（duration/interval/top/capture/event/mode/checkupFormat 等字符串→数值/枚举转换）。
- 目的：`toDispatchOptions`（`src/cli/commands/perf/shared.ts`）是新增转换层，需单测覆盖边界（空串、非法数值、未提供）。

### 1.4 远程守卫（SSH）矩阵
- 位置：`src/sdk/perf/__tests__/perf-sdk.test.ts`
- 建议对 `REMOTE_RUNNER_CAPABILITIES`（`src/perf/dispatch.ts`）做数据驱动测试：
  - 列表内能力 + `perf.useSsh()` → 不抛 `UnsupportedPlatform`；
  - 列表外能力 + `perf.useSsh()` → 抛 `UnsupportedPlatform`。
- 目的：T4 守卫依赖该清单，清单变更时测试自动校验。

### 1.5 watch SSH 守卫
- 位置：`src/sdk/perf/__tests__/perf-sdk.test.ts`
- 已新增用例验证 `useSsh()` 后 `run` 抛错；建议再补一条 `perf.useSsh(...); await perf.watch(pid)` 断言抛 `UnsupportedPlatform`（T11）。

---

## 2. 需要真实工具链的集成测试（本地）

> 建议在安装了 `perf` / `py-spy` / `async-profiler(asprof)` / JDK(`jcmd/jstack/jmap/jstat`) / valgrind / Go 工具链的 Linux 主机上执行。

### 2.1 runner 注入回归（T7 核心）
对以下「基于 stdout 输出」的能力，验证注入自定义 runner 时命令确实经由该 runner 执行（可用一个记录调用的 FakeRunner）：
- `cpu.stat`（CpuProfiler → `runPerfStat`）
- `syscall.summary`（SyscallTracer → `runStraceSummary`）
- `vm.jinfo` / `vm.nmt` / `vm.jattach`（JvmProfiler → `runJdkTool/runJattach`）
- `python.dump` / `python.record`（PythonProfiler → `runPySpy`）
- `rust.cpu` / `dotnet.counters` / `ruby.cpu` / `php.dump`（既有注入点）
- `native.cachegrind` / `native.gdbstack`（NativeProfiler）
- 断言：FakeRunner.run 被调用、参数（executable/args）正确、结果解析正常。

### 2.2 CPU profile 组合（compose 透传）
- 验证 `perf.cpuProfile(target)` 在 jvm/go/python/native 目标下，当注入 runner 时，内部 `JvmProfiler/GoProfiler/PythonProfiler/CpuProfiler` 使用的 runner 与注入值一致（可通过 spy 各 profiler 构造或观测 FakeRunner 调用）。
- 注意：`cpu-profile.ts` 的 **runtime provider 分支**（`provider.cpu`，见 `src/perf/runtime/*`）目前**尚未接收 runner**；对存在 provider 的运行时（如 jvm/python/go），`cpu.profile` 可能仍走本地 provider。需补一项测试确认该分支行为，或先接受「provider 分支暂不远程」的现状（见第 4 节）。

### 2.3 端到端最小采样
- `dap perf run cpu.stat --pid <本机 java 进程>` → 有统计输出。
- `dap perf run python.dump --pid <本机 python 进程>` → 有栈输出。
- `dap perf run vm.jinfo --pid <本机 java 进程>` → 有 JVM 参数。
- `dap perf doctor` → 预检通过/给出正确建议。

---

## 3. 需要远端环境的集成测试（SSH / daemon）

### 3.1 SSH 命令下发（仅 stdout 类能力）
- 搭建可 SSH 登录的远端（装有 JDK / perf / py-spy）。
- `const perf = createPerfClient(); perf.useSsh("ssh://user@host");`
- 验证 `cpu.stat` / `vm.jinfo` / `syscall.summary` 等**stdout 类**能力能远程采样并把结果回传。
- 对**文件产物类**能力（cpu.c2c、python.record、rust.flame、dotnet.dump 等）验证当前行为：预期会因「远端生成文件、本地读取」而报错（见第 4 节），确认报错信息可定位。

### 3.2 daemon 执行
- 通过 `Debugger.connectViaDaemon` 或 CLI daemon 模式，`debugger.perf` 自动 `useDaemon`。
- 验证 `dbg.perf.run("vm.jinfo", pid)` 走 daemon `perfRun` 通道。

### 3.3 watch 守护
- daemon 模式下 `perf.watch(target)` 正常返回采样点与告警；SSH 模式下 `perf.watch` 明确抛 `UnsupportedPlatform`（T11）。

---

## 4. 已知限制与待补代码（这些测试当前预期「失败/受限」，属已知范围）

以下为本次**未完整闭环**的部分，测试时应标记为 known-limitation，而不是回归：

1. **远端文件读取未闭环（重要）**：多数 profiler 采样后把结果写成**远端主机上的文件**（`perf.data`、speedscope.json、`asprof` 输出、`jmap` dump 等），随后在本地用 `fs.readFile` 读取。runner 接口已有可选 `readFile/removeFile`，但 `CpuProfiler`（record/report）、`PythonProfiler.record`、`JvmProfiler`（jfr file 读取部分）、`readCollapsedFile`（async-profiler）等**尚未统一改用 `runner.readFile`**。因此通过 SSH 执行这些「产物文件类」能力会失败。后续需按能力逐个把本地文件读取改为 `runner.readFile?.() ?? fs.readFile()`。
2. **runtime provider 未接收 runner**：`src/perf/runtime/*` 的 `RuntimeProviderContext` 仅含 `config`，`cpu.profile`/`cpu.offcpu`/`mem.profile` 等走 provider 的路径仍本地执行。后续需给 `RuntimeProviderContext` 增加 `runner` 并透传到各 provider 内部 profiler。
3. **其余 compose 工作流**（mem.profile / gc.sample / io.profile / trace.run / thread.lock / thread.hang / baseline / checkup / heap.diff）内部仍以 `{ config }` 创建 profiler，未透传 runner；目前仅 `cpu.profile` 的 fallback 分支已透传。
4. **T9 懒加载**：`Debugger.perf` 是同步 getter，`sdk/index.ts` 静态再导出 `PerfClient`，导入 SDK 即加载 perf 域。真正懒加载需引入异步入口（如 `perfAsync()`）或拆分导出，属 API 设计变更，本次暂缓。
5. **T10 目标输入 Zod 化**：`src/sdk/perf/target.ts` 仍用启发式（`isPerfTarget`/`looksLikeEndpoint`/字段探测）判定输入。改用 discriminated union 属行为敏感改造，本次暂缓以免影响既有解析行为；如需推进，建议新增 schema 并保留旧路径做兼容，再逐步切换。

---

## 5. 建议的执行顺序

1. 先补 1.1–1.5 的纯单测（无外部依赖，纳入 `npm test`）。
2. 再在本机装 JDK + perf + py-spy 跑 2.1–2.3。
3. 最后用一台可 SSH 的远端跑 3.1–3.3，并据第 4 节确认 known-limitation 是否符合预期。
4. 若需要把「产物文件类能力」也变成真远程，按 4.1 逐步改造 `runner.readFile` 后再补对应 3.1 用例。

---

## 6. 涉及本次改动的关键文件（便于定位测试目标）

- `src/perf/dispatch.ts`（新增，能力分发 + `REMOTE_RUNNER_CAPABILITIES`）
- `src/sdk/perf/client.ts`（`run()`、`watch()` 守卫、`runProfile` 事件）
- `src/sdk/perf/events.ts`（profile/error 事件载荷）
- `src/cli/commands/perf/run.ts`、`src/cli/commands/perf/shared.ts`（`toDispatchOptions`，CLI 复用 dispatch）
- `src/perf/tools/*.ts`（jdk/python/perf/syscall/jfr/go-pprof/async-profiler/valgrind 增加 `runner`）
- `src/perf/analysis/cpu.ts`、`memory.ts`、`syscall.ts`（`runner` 透传）
- `src/perf/profilers/jvm.ts`、`python.ts`、`go.ts`（`runner` 透传）
- `src/perf/analysis/analyzer.ts`（把 runner 传给上述分析器）
- `src/perf/compose/cpu-profile.ts`（fallback 分支透传 runner）
