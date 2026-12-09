# SDK 性能集成整改 — 剩余任务设计方案（第二阶段）

日期：2026-12-09
基线提交：`a1402ee update sdk-perf`（HEAD，main 分支）
前置方案：`docs/plan/2026-12-09-sdk-perf-integration-remediation.md`
前置测试说明：`docs/plan/2026-12-09-sdk-perf-remediation-remaining-tests.md`
范围：`src/perf`（性能域）、`src/sdk/perf`（SDK 门面）、`src/sdk/debugger.ts`、`src/sdk/index.ts`、`src/cli/commands/perf`、
`src/perf/__tests__`、`tests/e2e`、`tests/daemon-e2e`
约定：代码内标识符与文件路径用英文，文档叙述用中文；不重命名或删除已冻结能力名；所有改造默认保持 `runner === undefined` 时的既有本地行为不变。

---

## 0. 结论与边界

HEAD 已完成第一阶段 T1–T6、T8、T11，并部分完成 T7：

| 已落地 | 证据 |
| ---- | ---- |
| 事件载荷（`result`/`durationMs`、error 桥接） | `src/sdk/perf/events.ts`、`client.ts` 的 `runProfile` |
| 能力级分发器（67+ 能力） | `src/perf/dispatch.ts`（494 行） |
| `PerfClient.run` / SSH 能力守卫 | `src/sdk/perf/client.ts` 的 `run()` |
| CLI 复用 dispatch | `src/cli/commands/perf/shared.ts` 的 `toDispatchOptions` |
| watch SSH 诚实化 | `src/sdk/perf/client.ts:438` |
| 主要 profiler / tools / analyzer 注入 runner | `analyzer.ts:155`、`tools/*`、`profilers/{jvm,python,go,php}.ts` |

仍未闭环、构成本阶段工作面的四类缺口：

1. **远端文件产物读取**：采样文件在远端生成，仍用本地 `fs.readFile` 读取（`readCollapsedFile`、`python.record`、`massif` 等），SSH 下必然失败。
2. **runner 透传断链**：`runtime provider` 与 8 个 `compose.*` 工作流仍只接收 `{ config }`，导致 provider/组合路径静默本地执行。
3. **远程工具探测**：`findExecutable` 只查本机 PATH，SSH 场景下即使远端有 `jcmd/asprof/py-spy` 也会误报 `ToolNotFound`。
4. **次级增强**：T9 懒加载、T10 目标输入 Zod 化、单元/集成测试补齐（前置文档 1.1–1.5、2.1–2.3、3.1–3.3）。

本方案不改变采样语义与能力目录；只把"已声明支持远程"的能力真正闭环，并把仍不支持的路径显式报错。

---

## 1. 剩余任务总览

| 编号 | 任务 | 对应前置编号 | 优先级 | 依赖 |
| ---- | ---- | ------------ | ------ | ---- |
| R1 | 远端产物文件读取/清理闭环 | T7（文件部分） | P0 | 无 |
| R2 | `RuntimeProviderContext` 增加并透传 runner | T7（provider 部分） | P0 | R1 部分 |
| R3 | 8 个 compose 工作流 deps 增加 runner 并透传 | T7（compose 部分） | P0 | R2 |
| R4 | 远程工具探测回退（`findExecutable` + `checkPerfAvailable`） | T7（探测部分） | P1 | R2/R3 |
| R5 | 远程能力清单校准与守卫分层（SSH / daemon / 端点式） | T4 延伸 | P0 | R1–R4 |
| R6 | 补齐纯单元测试 1.1–1.5 | 前置 §1 | P0 | R5 |
| R7 | 集成测试骨架（FakeRunner / 真实工具链 / SSH / daemon） | 前置 §2–§3 | P1 | R1–R5 |
| R8 | T9 SDK 对 perf 域懒加载 | T9 | P2 | 无（可并行） |
| R9 | T10 目标输入 Zod 判别 | T10 | P2 | 无（可并行） |

主要文件：

- R1：`src/perf/artifacts.ts`、`tools/async-profiler.ts`、`profilers/{jvm,python,node}.ts`、
  `analysis/{memory,cpu}.ts`
- R2：`src/perf/runtime/*`、`compose/cpu-profile.ts`、`dispatch.ts`
- R3：`src/perf/compose/*`、`analysis/analyzer.ts:210`
- R4：`src/perf/capability.ts`、`tools/*`、`analysis/*`
- R5：`src/perf/dispatch.ts:33`、`src/sdk/perf/client.ts:163`
- R6：`src/perf/__tests__/dispatch.test.ts`、`src/sdk/perf/__tests__/perf-sdk.test.ts`、
  新增 CLI 测试
- R7：`tests/e2e/scenarios/perf/*`、`tests/daemon-e2e/*`
- R8：`src/sdk/debugger.ts:49`、`src/sdk/index.ts:109`、`src/sdk/perf/*`
- R9：`src/sdk/perf/target.ts`、新增 `target-schema.ts`

---

## 2. 关键现状证据（改造前必读）

| 位置 | 现状 | 影响 |
| ---- | ---- | ---- |
| `src/perf/runners/runner.ts:49,51` | 接口已声明可选 `readFile` / `removeFile` | 抽象已具备，只差调用方使用 |
| `src/perf/runners/ssh-runner.ts:267` | `readFile` 通过远端 `base64` 读取 | SSH 文件回传可用（受命令输出上限约束） |
| `src/perf/runners/daemon-runner.ts:242` | `readFile` 通过 `perfArtifact` 拉取（默认 32MB） | daemon 文件回传可用 |
| `src/perf/artifacts.ts:13,26` | 已有 `readArtifactText` / `removeArtifact` | 统一入口已存在，但仅在少数路径使用 |
| `src/perf/tools/async-profiler.ts:111` | `readCollapsedFile(file)` 本地 `fs.readFile` | JVM cpu/wall/alloc/lock 远端全部失败 |
| `src/perf/profilers/jvm.ts:378,398,416,462` | 四处调用 `readCollapsedFile(file)` | 同上 |
| `src/perf/profilers/jvm.ts:545` | `jhsdb` 硬编码 `new LocalCommandRunner()` | SSH 下静默本地 |
| `src/perf/profilers/python.ts:161` | `record` 输出用本地 `fs.readFile` | `python.record` 远端失败 |
| `src/perf/analysis/memory.ts:58` | `massif` 输出用本地 `fs.readFile` | `mem.*`（massif 分支）远端失败 |
| `src/perf/analysis/cpu.ts:126,140` | `perf.data` 用本地 `fs.unlink` 清理 | 远端残留文件，且删除的是本地错误路径 |
| `src/perf/runtime/provider.ts:71` | `RuntimeProviderContext` 仅 `{ config }` | provider 分支无法远程 |
| `src/perf/compose/cpu-profile.ts:50` | provider 调用只传 `{ config }` | `cpu.profile` 对 jvm/go/python 可能仍本地执行 |
| `src/perf/dispatch.ts:209` | `provider.offCpu(..., { config })` | `cpu.offcpu` provider 分支同上 |
| `src/perf/analysis/analyzer.ts:210` | `buildCompose` 仅 `cpuProfile` 传 runner | 其余 8 个工作流断链 |
| `src/perf/capability.ts:76` | `findExecutable` 只查本机 PATH，缓存键不含 runner | SSH 下工具误报缺失 |
| `src/perf/capability.ts:189` | `checkPerfAvailable` 硬编码 `LocalCommandRunner` | 远端 perf 预检永远走本地 |
| `src/perf/dispatch.ts:33` | `REMOTE_RUNNER_CAPABILITIES` 手工清单，且未含 `cpu.profile`/`go.cpu` 等 | 守卫与实际能力不同步 |
| `src/sdk/perf/client.ts:163` | 守卫只判断 `SshCommandRunner` | daemon / 端点式能力语义未分层 |
| `src/sdk/debugger.ts:49,50,1710` | 顶层静态导入 `supportsPerf`/`createPerfClient` | 导入 SDK 即加载 analyzer 栈 |
| `src/sdk/index.ts:109` | 静态再导出 `PerfClient` | 同上 |
| `src/sdk/perf/target.ts:63` | `isPerfTarget` / `looksLikeEndpoint` 启发式 | 输入歧义无法给出结构化错误 |
| `package.json:101` | `zod@4.3.6` 已在运行依赖 | T10 无新增依赖 |

---

## 3. R1：远端产物文件读取/清理闭环

### 3.1 目标

凡"远端命令写出文件、本地解析"的路径，一律改为"远端命令写出文件 → `runner.readFile` 取回 → 解析"；清理一律走 `runner.removeFile`。
`runner === undefined`（默认本地）时行为与现在完全一致。

### 3.2 统一抽象

在 `src/perf/artifacts.ts` 现有 `readArtifactText(runner, file)` / `removeArtifact(runner, file)` 基础上补一个二进制读取，避免各模块重复写
`runner.readFile?.() ?? fs.readFile()`：

```ts
// 建议新增（artifacts.ts）
export async function readArtifactBuffer(
  runner: ExternalCommandRunner | undefined,
  file: string,
): Promise<Buffer> {
  if (runner?.readFile !== undefined) return runner.readFile(file);
  return fs.readFile(file);
}
```

约定：

- **纯文本产物**（collapsed、speedscope、GC log、trace、dhat）→ `readArtifactText`。
- **二进制产物**（`perf.data` 二次处理、pprof、jfr 原文件）→ `readArtifactBuffer`；但若下游工具本身需要以"文件路径"作为参数（如 `jfr print --json <file>`、
  `perf report -i <dataFile>`），应继续通过 `runner.run(tool, [...file])` 由远端工具读取，**不要**先拉回本地再解析。
- **清理** → `removeArtifact(this.runner, file)`；保留 `keepArtifacts === true` 语义。

### 3.3 逐点改造

| 文件:行 | 改造方式 | 备注 |
| ---- | ---- | ---- |
| `tools/async-profiler.ts:111` | `readCollapsedFile(file, runner?)`，内部用 `readArtifactText` | 签名向后兼容（第二参可选） |
| `profilers/jvm.ts:378,398,416,462` | 调用处传 `this.runner` | 四处同一改动 |
| `profilers/jvm.ts:545` | 改为 `this.runner ?? new LocalCommandRunner()` | `jhsdb` 属 core 文件分析 |
| `profilers/python.ts:161` | 改 `readArtifactText`，成功后清理 | 保留原 `OutputParseError` |
| `analysis/memory.ts:58` | `readArtifactText(this.runner, file)` | massif |
| `analysis/memory.ts:80-121` | 已是 `this.runner ?? LocalCommandRunner`，确认 `printer` 分支传入集体一致 | heaptrack |
| `analysis/cpu.ts:112-121` | `removeArtifact(this.runner, dataFile)` | 两处 `fs.unlink` |
| `profilers/rust.ts:212` | `readArtifactText(this.runner, entry.file)` | dhat 产物 |
| `profilers/go-trace.ts:59,83,115` | `readArtifactText`（trace 文件可能由远端生成） | 需与 R4 一同验证 |
| `profilers/node.ts:71,87,165`（`tools/node-report.ts`） | `readArtifactText` | GC log / report 输入 |
| `analysis/native/index.ts:363` | `/proc/<pid>/maps` 走 runner 读取 | SSH `base64` 可用 |
| `analysis/prober.ts:165,172` | `/proc/<pid>/cmdline`、`/proc/<pid>/comm` 同上 | 远程目标探测 |
| `watch.ts:328` | `new GcMonitor({ config })` → 透传 `options.runner` | 与 R3 联动 |

> 不建议本阶段改造的路径（列入 known-limitation）：`tools/php.ts` 的本地任务目录（`taskRoot`）与 `store.ts`/`output/bundle.ts`
的本地归档语义——它们服务本地交付物，不属于采样产物。

### 3.4 远端路径与临时目录

当前默认输出目录混用 `"."`、`config.outputDir`、`os.tmpdir()`，SSH 下有两类问题：目录可能在远端不存在；本地 `fs.mkdir` 对远端无效。

设计：

- 新增 `src/perf/runners/paths.ts`（或并入 `artifacts.ts`）：
  - `defaultRemoteTmpDir(runner): string` → 远程（SSH/daemon）返回 `/tmp`，本地返回 `os.tmpdir()`。
  - `ensureWorkDir(runner, dir): Promise<void>` → 本地 `fs.mkdir({recursive:true})`；远程执行
  `runner.run("mkdir", ["-p", dir])`（`mkdir -p` 幂等）。
- 所有默认文件路径（`asprof-*.collapsed`、`py-spy-*.speedscope.json`、`perf.data`、`massif.out.*`）统一由该模块生成。
- `--out`/`--output-file` 显式传入时视为**目标主机路径**，不再本地创建父目录；在 CLI 帮助与 README 中明确"远程模式下的路径语义为目标主机路径"。

### 3.5 大小与稳定性约束

- SSH `readFile` 依赖 `base64` 走 stdout，受 `maxOutputBytes`（默认 16MB）限制；daemon 默认 32MB。超过阈值时**显式报错**并提示改用 daemon 或手动拉取，
  不做静默截断：

```ts
throw new PerfError(PerfErrorCode.OutputParseError,
  `Artifact '${file}' is too large to pull over SSH (limit 16MB)`,
  ["Use a daemon runner for large artifacts, or copy the file manually and rerun with --folded/--file."]);
```

- 建议为 SSH 增加可配置 `maxArtifactBytes`（放入 `PerfConfig`），并在 `readFile` 前检查远端文件大小（`stat -c %s`）。

### 3.6 验收

- 单测：FakeRunner 提供 `readFile`，断言 `readCollapsedFile`/`python.record`/`massif` 未调用
  `fs.readFile`（`vi.mock("node:fs/promises")`），且读取路径为远端文件。
- 单测：`keepArtifacts=false` 时调用 `runner.removeFile`；`=true` 时不调用。
- 集成：SSH 远端跑 `cpu.profile`（jvm/go/python）与 `python.record`，断言结果与本地一致（样本内容可比对）。

---

## 4. R2：`RuntimeProviderContext` 增加 runner

### 4.1 接口变更

`src/perf/runtime/provider.ts:71`：

```ts
export interface RuntimeProviderContext {
  config?: Partial<PerfConfig>;
  /** Command runner for daemon / SSH execution (absent => local) */
  runner?: ExternalCommandRunner;
}
```

### 4.2 provider 内部透传

所有 `runtime/*.ts` 的 `new XxxProfiler({ config: context.config })` 统一改为：

```ts
new XxxProfiler({
  config: context.config,
  ...(context.runner === undefined ? {} : { runner: context.runner }),
})
```

涉及：`runtime/{jvm,go,python,node,native,rust,dotnet,ruby,php}.ts` 的全部构造点（含 `GcMonitor`、`ThreadDumper`、`CpuProfiler`、
`NativeProfiler`）。

### 4.3 调用方传入

- `src/perf/compose/cpu-profile.ts:50`：
  `provider.cpu(target, {...}, { config, ...(deps.runner ? { runner: deps.runner } : {}) })`。
- `src/perf/dispatch.ts:209`：`cpu.offcpu` 的 provider 分支需要拿到当前 runner。`PerfAnalyzer` 目前把 `runner` 设为
  `private`（`analyzer.ts:127`）。建议增加只读访问器：

```ts
/** Runner used for daemon/SSH execution (undefined => local) */
get commandRunner(): ExternalCommandRunner | undefined { return this.runner; }
```

  然后 `dispatch.ts` 使用 `analyzer.commandRunner` 构造 context。该 getter 是增量 API，不影响既有调用。
- `compose/*` 通过 `analyzer.buildCompose` 统一传入（见 R3）。

### 4.4 风险

- provider 分支此前完全不看 runner，改动后在本地（`runner === undefined`）行为应逐字节一致；用现有 `cpu.profile` 单测锁定默认参数。
- `JvmProfiler` 等构造参数为可选对象，新增字段不会破坏外部调用。

---

## 5. R3：compose 工作流 runner 透传

### 5.1 统一 deps 类型

新增 `src/perf/compose/deps.ts`：

```ts
import type { PerfConfig } from "../../types/config.js";
import type { ExternalCommandRunner } from "../runners/runner.js";

/** Shared dependencies for compose workflows */
export interface PerfComposeDeps {
  config?: Partial<PerfConfig>;
  runner?: ExternalCommandRunner;
}
```

各 compose 函数签名 `deps: { config?: Partial<PerfConfig> }` 替换为 `PerfComposeDeps`：

| 函数 | 文件:行 | 内部需传 runner 的构造点 |
| ---- | ---- | ---- |
| `performanceCheckup` | `compose/checkup/index.ts:19` | `checkup/collect.ts:143,144,211,283,330,402` |
| `cpuProfile` | `compose/cpu-profile.ts:31` | 已透传 fallback；补 provider（R2） |
| `heapDiffAnalysis` | `compose/heap-diff.ts:21` | `:81,96` |
| `memoryProfile` | `compose/memory-profile.ts:21` | `:90,120` |
| `gcAnalysis` | `compose/gc-analysis.ts:20` | `:33,69,85,106` |
| `jfrAnalysis` | `compose/jfr-analysis.ts` | `:27` |
| `traceAnalysis` | `compose/trace-analysis.ts:15` | `:22` |
| `lockAnalysis` | `compose/lock.ts:21` | `:33,63,79,94` |
| `ioProfile` | `compose/io.ts:19` | 内部 profiler 构造点 |
| `hangAnalysis` | `compose/hang.ts:20` | `:47,77,81,109` |
| `baselineCompare` | `compose/baseline.ts:22` | 内部 cpuProfile 调用 |

统一写法：

```ts
new JvmProfiler({
  config,
  ...(deps.runner === undefined ? {} : { runner: deps.runner }),
})
```

### 5.2 `analyzer.buildCompose` 全量传 runner

`src/perf/analysis/analyzer.ts:210` 中每个 compose 调用改为
`{ config: this.config, ...(this.runner === undefined ? {} : { runner: this.runner }) }`。

### 5.3 watch

`src/perf/watch.ts:328` 的 `GcMonitor` 与其它 watch 内部采样器需要 runner。建议 `PerfWatchOptions` 增加可选
`runner?: ExternalCommandRunner`（`watch.ts` 类型处），`PerfClient.watch` 传入 `this.runnerInstance`；SSH 仍按 T11 直接拒绝（守卫在
`client.ts:438`），daemon 走 `executor` 已有路径，但 `GcMonitor` 仍应使用 daemon runner 以保持文件读取一致。

### 5.4 验收

- 单测：`vi.spyOn` 各 profiler 构造（或 FakeRunner 调用记录），断言 8 个工作流在注入 runner 时 runner 到达底层（前置测试 2.2 的纯单测版本）。
- 现有全量单测通过，证明 `runner undefined` 无回归。

---

## 6. R4：远程工具探测

### 6.1 问题

`findExecutable`（`capability.ts:76`）只检查本机 `toolPaths`/PATH，返回本机绝对路径，随后 `runner.run(executable, ...)` 会把**本机路径**拼进 SSH
远程命令。两个错误：本机不存在时报 `ToolNotFound`；本机存在但远端路径不同（如 `/usr/lib/jvm/.../bin/jcmd`）时远端执行失败。

### 6.2 设计

新增一个 runner 感知的解析层（不改 `findExecutable` 的既有语义与缓存）：

```ts
// capability.ts 或新模块 src/perf/runners/executable.ts
export interface ResolveToolOptions extends FindExecutableOptions {
  runner?: ExternalCommandRunner;
}

/** Resolve a tool for the effective execution host.
 *  - local (no runner): absolute path when found, else undefined
 *  - remote (SSH/daemon): prefer bare executable name so the remote PATH resolves it;
 *    when an explicit toolPaths override exists, use it verbatim.
 */
export async function resolveExecutable(
  name: string,
  options: ResolveToolOptions = {},
): Promise<string | undefined>;
```

规则：

1. `runner === undefined` → 完全委托 `findExecutable`。
2. 远程 + `options.toolPaths?.[name]` 存在 → 返回该值（视为目标主机路径）。
3. 远程 + 未配置 override → 返回 `name`（裸命令名），由远端 shell PATH 解析；**不做**本地存在性校验。
4. 可选增强：首次解析时用 `runner.run("command", ["-v", name])` 探测，结果按 `(runnerKind, host, name)` 缓存并在 `setRunner` 时清空。
   默认关闭探测（避免每次多一次 SSH 往返），仅在 `--strict-tools` 或 daemon 预检时启用。

### 6.3 需要改造的调用点

| 位置 | 处理 |
| ---- | ---- |
| `profilers/jvm.ts`（jdk 工具、jattach、jhsdb） | 改用 `resolveExecutable` + `this.runner` |
| `profilers/go.ts`、`python.ts`（`resolvePySpy`）、`php.ts`、`ruby.ts`、`dotnet.ts`、`rust.ts` | 同上 |
| `analysis/{cpu,native}`、`tools/*` | 同上 |
| `capability.ts:189 checkPerfAvailable` | 增加 `runner` 参数并远程试跑（建议区分远端/本地） |
| `analysis/cpu.ts:stat/profile` 等 | 确保传给 `runner.run` 的第一个参数来自 `resolveExecutable` |

注意：`resolveExecutable` 目前是异步，部分调用点是同步函数（如 `ensureAsyncProfiler`）。处理方式：
- 让 `ensureAsyncProfiler` 保留同步默认（本地），新增异步 `ensureAsyncProfilerAsync`；或
- 把 `runAsyncProfiler` 内部改为 `await resolveExecutable`，同步 `ensureAsyncProfiler` 仅用于本地校验与错误信息生成。

推荐后者：把"是否找到工具"的校验下移到真正的执行函数，对外同步 helper 保留但只用于本地。

### 6.4 验收

- 单测：FakeRunner + 无 `runner` 两种情况，断言 remote 返回 `jcmd` 而非本机绝对路径；显式 `toolPaths` 时原样返回。
- 单测：`checkPerfAvailable(runner)` 断言命令经 runner 执行。
- 集成：SSH 远端（未在本机装 JDK）执行 `vm.jinfo` 成功。

---

## 7. R5：远程能力清单校准与守卫分层

### 7.1 现状问题

`REMOTE_RUNNER_CAPABILITIES`（`dispatch.ts:33`）是平铺白名单，存在三个问题：

1. 与 R1–R3 进度不同步（例如 `cpu.profile` 完全透传后仍为 `false`）。
2. 不区分 **SSH** 与 **daemon**：daemon 与目标通常同机，能力可用性不同。
3. 不区分 **端点式**（CDP/JMX/pprof，不依赖 runner，SSH 下也可用）与 **命令式**（依赖 runner）。

### 7.2 数据表设计

用显式表替换数组：

```ts
export type RemoteRunnerKind = "ssh" | "daemon";

export interface RemoteSupport {
  /** Runs through the injected command runner for command-based sampling */
  runner: boolean;
  /** Endpoint-based (CDP/JMX/pprof): no local files, no runner needed */
  endpoint?: boolean;
  /** Reads files produced on the target host (requires R1 readFile) */
  artifacts?: boolean;
}

export const REMOTE_SUPPORT: Readonly<Record<string, RemoteSupport>> = { ... };

export function capabilitySupportsRemoteRunner(
  name: string,
  kind: RemoteRunnerKind = "ssh",
): boolean;
```

建议初始值（本阶段完成后的目标态）：

| 分类 | 能力 | runner | artifacts | 说明 |
| ---- | ---- | ---- | ---- | ---- |
| stdout 类 | `cpu.stat`、`syscall.*`、`vm.jinfo/nmt`、`go.*`、`python.dump`、`dotnet.*`、`ruby.*` | 是 | 否 | R4 后 |
| 文件产物类 | `cpu.profile`、`mem.profile`、`gc.jfr`、`python.record`、`native.*` | 是 | 是 | R1 完成后允许 SSH |
| 端点式 | `node.cpu/heap/report/loop/snapshot`、JMX 相关 | 否 | 否 | SSH 下应放行（`endpoint: true`） |
| 不支持 | 其余 | 否 | 否 | 显式 `UnsupportedPlatform` |

> 目标态落地前，表中 `runner: true` 的项必须先由 R1–R4 的测试证明；**不允许**"先放行、后实现"。

### 7.3 守卫逻辑

`src/sdk/perf/client.ts:163` 改为：

```ts
const kind = this.runnerInstance instanceof SshCommandRunner ? "ssh"
  : this.runnerInstance instanceof DaemonCommandRunner ? "daemon"
  : undefined;
if (kind !== undefined && !capabilitySupportsRemoteRunner(capabilityName, kind)) {
  throw new PerfError(PerfErrorCode.UnsupportedPlatform, ...);
}
```

对 `daemon` 的说明：

- daemon runner 在目标侧执行命令，`readFile` 已实现（`daemon-runner.ts:242`），因此文件产物类能力在 R1 完成后应允许。
- `node.*` 等端点式能力即便配了 SSH runner 也不该报错；守卫需先查 `endpoint: true`。

### 7.4 CLI 同步

`src/cli/commands/perf/run.ts` 与 `shared.ts` 不直接调用守卫，但错误码与建议文案应复用同一 `PerfError` 工厂，保证 CLI 与 SDK 提示一致。建议在
`dispatch.ts` 暴露：

```ts
export function unsupportedRemoteError(name: string, kind: RemoteRunnerKind): PerfError;
```

### 7.5 验收

- 数据驱动单测：表内每项断言 `run()` 是否抛错（前置 1.4）。
- 表外新增能力若在 catalog `implemented === true` 但不在 `REMOTE_SUPPORT`，单测报警（防止漏配）。
- CLI 与 SDK 对同一场景错误码一致。

---

## 8. R6：单元测试补齐（前置 1.1–1.5）

### 8.1 全能力冒烟（前置 1.1）

位置：`src/sdk/perf/__tests__/perf-sdk.test.ts` 新增 `describe("perf client run full catalog")`。

设计：
- 用 `Proxy` 自动 stub `analyzer` 的所有方法，避免为 67+ 能力手写 mock：

```ts
function stubAnalyzer(): PerfAnalyzer {
  const handler: ProxyHandler<Record<string, unknown>> = {
    get(target, prop) {
      if (prop === "config") return {};
      const node = (target[prop as string] ??= new Proxy(function () {}, handler));
      return node;
    },
    apply() { return Promise.resolve({ ok: true }); },
  };
  return new Proxy({}, handler) as unknown as PerfAnalyzer;
}
```

- 遍历 `perf.capabilities().filter(c => c.implemented)`：
  - `capabilityNeedsTarget(name) === false` 的传 `undefined` 目标；
  - 其余传 `{ pid: 1234, runtime: "jvm", source: "pid" }`；
  - options 按能力补最小必需输入（`command`/`folded`/`log`/`dir` 等，可从 catalog 的输入元数据或一个 `MINIMAL_OPTIONS` 常量表取得）。
- 断言：**不出现** `PerfErrorCode.NotImplemented`；允许 `InvalidInput`（缺必需输入）；事件收到 `profile` 或 `error` 二者之一。
- 额外断言：`capabilities().filter(implemented)` 中的每个名字都能被 `dispatchPerfCapability` 处理（用 spy 判断）——防止 case 漏迁。

### 8.2 dispatch 默认值与 CLI 一致（前置 1.2）

位置：`src/perf/__tests__/dispatch.test.ts`。

数据表：

```ts
const DEFAULT_DURATIONS: Record<string, number> = {
  "cpu.profile": 8000, "cpu.stat": 5000, "cpu.c2c": 5000, "cpu.async": 5000,
  "mem.profile": 10000, "mem.diff": 10000, "thread.lock": 5000,
  "gc.sample": 10000, "gc.jfr": 15000, "io.profile": 5000,
  "python.record": 8000, "ruby.cpu": 8000, "node.cpu": 8000, ...
};
```

逐个 `it` 或用 `it.each` 断言 `dispatchPerfCapability(..., {})` 传给下游的 `durationMs`。同时锁定 `go.bench` 默认 `packages=["./..."]`、
`profiles=["cpu"]`，`checkup` 默认 `format=json`、`cpuDurationMs=5000`。

### 8.3 CLI 契约测试（前置 1.3）

位置：新增 `src/cli/commands/perf/__tests__/shared-dispatch.test.ts`（与现有 CLI 测试目录一致）。

覆盖 `toDispatchOptions`：
- 空串 / 纯空白 → `undefined`（不得变成 `NaN`）。
- `"5s"` → 5000，`"1500ms"` → 1500，`"2m"` → 120000，非法 `"abc"` → `undefined`。
- 枚举白名单：`event`/`mode`/`capture` 非法值 → `undefined`；`checkupFormat` 由 `format` 决定。
- 负数 `top`/`samples` 的当前行为（保留现状或显式拒绝，需在实现前确定并写进测试）。

### 8.4 远程守卫矩阵（前置 1.4）

数据驱动遍历 `REMOTE_SUPPORT`：

```ts
for (const [name, support] of Object.entries(REMOTE_SUPPORT)) {
  it(`${name} over ssh`, async () => { ... });
}
```

同时断言：表外能力 + SSH → 抛 `UnsupportedPlatform`；端点式能力 + SSH → 不抛。

### 8.5 watch SSH（前置 1.5）

`perf.useSsh(...)` 后 `await perf.watch(pid)` 断言 `UnsupportedPlatform`，并断言不含本地执行调用（FakeRunner 调用计数为 0）。

### 8.6 验收

`npm run typecheck`、`npm run lint`、`npx vitest run src/perf src/sdk/perf src/cli/commands/perf`、`npm test` 全绿；新增用例数建议
≥ 40（表驱动计入 `it.each` 计数）。

---

## 9. R7：集成测试骨架

### 9.1 分层

| 层级 | 位置 | 依赖 | CI 策略 |
| ---- | ---- | ---- | ---- |
| L1 FakeRunner 单测/集成 | `tests/e2e/scenarios/perf/runner-injection.test.ts` | 无外部工具 | 默认运行 |
| L2 真实工具链 | `tests/e2e/scenarios/perf/real-toolchain.test.ts` | JDK/perf/py-spy/asprof | `DAP_PERF_REAL_TOOLS=1` 否则跳过 |
| L3 SSH | `tests/e2e/scenarios/perf/ssh-runner.test.ts` | 可 SSH 远端 | `DAP_PERF_SSH_ENDPOINT` 存在时运行 |
| L4 daemon | `tests/daemon-e2e/perf-runner.test.ts` | 本机 daemon | 现有 daemon-e2e 流程 |

### 9.2 FakeRunner

新增 `tests/helpers/fake-runner.ts`：

```ts
export class FakeRunner implements ExternalCommandRunner {
  readonly calls: Array<{ executable: string; args: string[] }> = [];
  constructor(private readonly files: Record<string, string | Buffer> = {}) {}
  async run(executable: string, args: string[], _options?: CommandRunOptions): Promise<CommandResult> { ... }
  async runAsync(...): Promise<AsyncCommandHandle> { ... }
  async readFile(path: string): Promise<Buffer> { ... }
  async removeFile(path: string): Promise<void> { ... }
}
```

用途：
- 断言 `readFile` 被调用且路径来自采样命令的 `-f/--output`（验证 R1 的"路径一致性"）。
- 断言 `removeFile` 在 `keepArtifacts=false` 时被调用。
- 预置 collapsed/speedscope/massif 内容，验证解析链路不依赖本地文件系统。

### 9.3 真实工具链用例（对应前置 2.1–2.3）

- `cpu.stat` → 断言 FakeRunner 见 `perf stat`；真实模式下断言输出非空。
- `vm.jinfo` → 断言 `jcmd` 参数；真实模式下断言包含 `java.version`。
- `python.dump` → 断言 `py-spy dump --pid`。
- `cpu.profile` 目标 jvm/go/python → 断言 `JvmProfiler/GoProfiler/PythonProfiler` 接收到注入 runner（可通过 FakeRunner 调用记录或
  profiler 构造 spy）。
- `dap perf doctor` 真实模式预检。

### 9.4 远端用例（对应前置 3.1–3.3）

- SSH stdout 类：`cpu.stat`、`vm.jinfo`、`syscall.summary`。
- SSH 文件类（R1 完成后）：`python.record`、`cpu.profile`。
- 远端缺工具时：断言 `ToolNotFound` 提示指向远端安装（R4）。
- daemon：`dbg.perf.run("vm.jinfo", pid)` 走 `perfRun` 通道；`perf.watch` 正常。
- SSH `perf.watch` → `UnsupportedPlatform`。

### 9.5 已知限制的显式标记

前置文档 §4 的 5 条限制在 R1–R3 完成后应逐条消除或保留为 `it.todo`，并在测试代码内用 `// known-limitation:` 注释标注对应任务号，避免被误判为回归。

---

## 10. R8：T9 SDK 对 perf 域懒加载

### 10.1 现状

- `src/sdk/debugger.ts:49` → `../perf/index.js`（`supportsPerf`）
- `src/sdk/debugger.ts:50` → `./perf/index.js`（`createPerfClient`）
- `src/sdk/index.ts:109` → `./perf/index.js`（`PerfClient` 等）
- `src/sdk/perf/index.ts` → `client.js` → `../../perf/index.js` → `analysis/analyzer.js` +
  `tools/registration.js`（侧效应）

因此 `import { Debugger } from "cli-debugger"` 会同步加载整个 analyzer 栈与工具注册。

### 10.2 方案对比

| 方案 | 做法 | 风险 | 结论 |
| ---- | ---- | ---- | ---- |
| A. 轻量能力检测 | `supportsPerf` 改从 `perf/capability.js` 导入 | 极低 | 立即实施 |
| B. 根入口拆分导出 | 根入口只保留 `export type`，运行时走子路径 | 低（破坏性） | 建议做 |
| C. analyzer 延迟初始化 | 构造不建 analyzer，首次调用时加载 | 中（同步 API 调整） | 最终目标 |

### 10.3 推荐路线

**阶段 1（本阶段，低风险）**：

1. `debugger.ts:49` 改为 `import { supportsPerf } from "../perf/capability.js"`（确认该模块无重依赖；当前仅静态 import
   `node:fs/path/process`，动态 import runner，安全）。
2. `src/sdk/index.ts` 中 `PerfClient`/`createPerfClient` 运行时导出改为子路径——`package.json` 的 `exports` 已包含
   `"./sdk/perf"`（无需新增）；若担心破坏，阶段 1 仅做第 1 条与阶段 2 的 `perfAsync()`。
3. 新增 `Debugger.perfAsync(): Promise<PerfClient>`（动态 `await import("./perf/index.js")`），`get perf()` 保留并标注
   `@deprecated`（或标注"eager"），文档推荐 `perfAsync()`。

**阶段 2（可选，测量后决定）**：`client.ts` 内把 `PerfAnalyzer` 构造懒化：
- 构造函数只保存 `options`，`analyzerInstance` 改为 `Promise<PerfAnalyzer>` 或惰性 getter；
- `analyzer` getter 改为 `getAnalyzer(): PerfAnalyzer`（未初始化时抛 `PerfError`，提示用 `await perf.ready()`）并新增
  `async ready(): Promise<this>`；
- 所有 compose 方法内部 `const analyzer = await this.ensureAnalyzer()`。
  这是 API 语义变更，需要 minor/major 版本决策，建议单独立项。

### 10.4 验收

- `src/sdk/__tests__/lazy-perf.test.ts`（新增）：
  - `vi.mock("../perf/analysis/analyzer.js")`，`await import("../sdk/index.js")`，断言 mock 工厂未被调用；
  - `await dbg.perfAsync()` 后断言 analyzer 模块被加载；
  - `dbg.perf` 首次访问的既有行为由现有测试覆盖。
- 若采用阶段 2，增加"构造 PerfClient 不加载 analyzer"的断言。

---

## 11. R9：T10 目标输入 Zod 化

### 11.1 目标

用 schema 替代 `isPerfTarget`/`looksLikeEndpoint`/字段探测（`src/sdk/perf/target.ts:63-250`），同时**保持现有外部行为**（`string`
仍按端点/名称启发式，`{pid}` 仍优先于 hint 等）。

### 11.2 Schema 设计（`src/sdk/perf/target-schema.ts`）

```ts
import { z } from "zod";

const runtimeSchema = z.enum(["jvm","go","python","js","rust","dotnet","ruby","php","native","unknown"]);

export const resolvedTargetSchema = z.object({
  pid: z.number().int().positive(),
  runtime: runtimeSchema,
  source: z.string(),
}).loose();                    // resolved 允许附加字段（name/host/endpoint...）

export const pidInputSchema = z.object({
  pid: z.number().int().positive(),
  runtime: runtimeSchema.optional(),
  sessionId: z.string().optional(),
}).strict();

export const portInputSchema = z.object({
  port: z.number().int().positive(),
  host: z.string().optional(),
  ...
}).strict();
export const nameInputSchema = z.object({ name: z.string().min(1), ... }).strict();
export const endpointInputSchema = z.object({ endpoint: z.string().min(1), ... }).strict();
export const jmxInputSchema = z.object({ jmxEndpoint: z.string().min(1), host: z.string().optional(), ... }).strict();
export const hintSchema = z.object({
  launchPid: z.number().optional(),
  cdpPort: z.number().optional(),
  pprofEndpoint: z.string().optional(),
  jmxEndpoint: z.string().optional(),
  dotnetMonitorEndpoint: z.string().optional(),
}).loose();

export type ParsedTargetInput =
  | { kind: "resolved"; value: PerfTarget }
  | { kind: "pid" | "port" | "name" | "endpoint" | "jmx" | "hint"; value: ... };
```

### 11.3 解析顺序（与旧行为一致）

1. `number` → pid
2. `string` → 先 `looksLikeEndpoint`（保持旧启发式）→ endpoint 或 name
3. `resolvedTargetSchema`（pid+source 齐备）
4. `hintSchema`（仅 hint 字段）
5. `pidInputSchema` → `portInputSchema` → `endpointInputSchema` → `jmxInputSchema` → `nameInputSchema`
6. 全部失败 → 旧路径 `resolveFromHint(input as PerfTargetHint)`（兼容），并在 `strict` 模式下抛 `PerfError(InvalidInput)`，`suggestions`
   由 `z.ZodError.issues` 映射（path + message，最多 3 条）。

### 11.4 兼容开关

- 默认 `compat`：schema 不匹配时回退旧逻辑，行为与现在一致。
- `PERF_TARGET_VALIDATION=strict` 或 `PerfClientOptions.targetValidation = "strict"`：不回退，直接抛错。
- 阶段目标：先上 schema + compat（测试锁定等价性），下个版本再默认 strict。

### 11.5 测试（新增 `src/sdk/perf/__tests__/target-schema.test.ts`）

覆盖：
- `1234`、`"1234"`、`"java"`、`"ssh://u@h:22"`、`"service:jmx:rmi://..."`、`"5005@host"`。
- `{pid}` 缺 source（应为 pid input，不是 resolved）。
- `{pid, runtime, source}`（resolved）。
- `{launchPid}`（hint）。
- 歧义：`{pid, launchPid}`（旧行为下 hint 优先？需以现有代码为准并写死断言）。
- 非法：负 pid、浮点 pid、空 name、额外字段（strict 模式）。
- compat 与 strict 的差异行为。

---

## 12. 实施顺序与里程碑

| 里程碑 | 内容 | 前置 | 验证 |
| ---- | ---- | ---- | ---- |
| M1（P0） | R1 核心 + R2 + R3 + R5 表结构 + R6（1.1/1.2/1.4/1.5） | 无 | typecheck/lint/单测 |
| M2（P1） | R1 全量（node/rust/go-trace/native/prober）+ R4 + R5 清单放开 + R6（1.3） | M1 | 单测 + FakeRunner e2e |
| M3（P1） | R7 L1/L2 用例；R7 L3/L4 骨架（可跳过） | M2 | e2e（条件跳过） |
| M4（P2） | R8 阶段 1；R9 compat 模式 | 独立 | 新增单测 |

建议每个里程碑单独提交，避免"一次改 40+ 采样点"的重回归风险（延续第一阶段策略）。

---

## 13. 兼容性与风险

1. **远端路径语义**：`--out`/`--output-file` 在远程模式下表示目标主机路径，与本地语义不同；需在 README/CLI help 明确，否则用户误判。
2. **SSH 传输上限**：`base64` 走 stdout，16MB（SSH）/32MB（daemon）上限；大堆转储必须显式报错并引导 daemon/手工拉取，禁止截断。
3. **能力清单漂移**：`REMOTE_SUPPORT` 是人工表，用单测把"catalog implemented 能力必须出现在表中"作为门禁。
4. **provider 分支行为**：`cpu.profile`/`cpu.offcpu` 在 provider 存在时优先走 provider；R2 后远程语义才正确。需用"runner 到达底层"的断言证明，而非只看返回值。
5. **懒加载 API 变更**：阶段 2 的 `analyzer` 同步 getter 调整属破坏性变更，必须单独版本与文档。
6. **Zod strict 切换**：默认 compat 保证等价；strict 前需一轮灰度（先 `PERF_TARGET_VALIDATION=strict` 内部试用）。
7. **代码清理**：`profilers/jvm.ts:372-470` 等处以重复展开方式传入 runner（同一对象中两次 `runner`）；
   `analysis/cpu.ts:132` 又把 `runner` 塞进 `findExecutable` 的选项（该类型不接受 runner，展开语法掩盖了错误）。
   R1/R2/R4 改造时应顺手清理，避免无效字段与冗余展开。

---

## 14. 验收标准（本阶段）

- `npm run typecheck` 通过。
- `npm run lint` 通过（无新增告警）。
- `npm test` 全量通过，新增用例 ≥ 40。
- FakeRunner 证明：① 文件产物经 `runner.readFile` 读取；② `keepArtifacts=false` 经 `runner.removeFile` 清理；③ 8 个 compose 工作流与 9 个
  runtime provider 在注入 runner 时把 runner 传到最底层 profiler；④ 远程工具解析返回远端可执行名而非本机绝对路径。
- `REMOTE_SUPPORT` 与 catalog `implemented` 集合同步；SSH 下不支持的能力一律显式 `UnsupportedPlatform`（端点式除外）。
- SSH 环境（若具备）完成 `cpu.stat`、`vm.jinfo`、`python.record`、`cpu.profile` 四个代表能力；daemon 环境完成 `vm.jinfo` 与 `watch`。
- `import { Debugger } from "cli-debugger"` 不再因 `supportsPerf` 触发 perf 域重型加载（R8 阶段 1 断言）。
- 文档更新：README 性能章节补充远程路径语义、`perfAsync`（若落地）、Zod strict 开关说明。

---

## 附录 A：改造点清单（文件:行 → 任务）

| 文件:行 | 改造 | 任务 |
| ---- | ---- | ---- |
| `src/perf/artifacts.ts:13,26` | 新增 `readArtifactBuffer`，导出复用 | R1 |
| `src/perf/tools/async-profiler.ts:111` | `readCollapsedFile(file, runner?)` | R1 |
| `src/perf/profilers/jvm.ts:378,398,416,462` | 传入 `this.runner` | R1 |
| `src/perf/profilers/jvm.ts:545` | 去硬编码 `LocalCommandRunner` | R1 |
| `src/perf/profilers/python.ts:161` | 改 `readArtifactText` + 清理 | R1 |
| `src/perf/analysis/memory.ts:58` | 改 `readArtifactText` | R1 |
| `src/perf/analysis/cpu.ts:112-121` | 改 `removeArtifact` | R1/R4 |
| `src/perf/profilers/rust.ts:85,111,126,212` | 透传 runner + 读产物 | R1/R3 |
| `src/perf/profilers/go-trace.ts:59,83,115` | 改 `readArtifactText` | R1 |
| `src/perf/profilers/node.ts:71,87` / `tools/node-report.ts:74,89,165` | 改 `readArtifactText` | R1 |
| `src/perf/analysis/native/index.ts:363` / `analysis/prober.ts:165,172` | `/proc` 读取走 runner | R1 |
| `src/perf/runtime/provider.ts:71` | `RuntimeProviderContext` 增加 `runner` | R2 |
| `src/perf/runtime/*.ts` | 各 provider 传入 `context.runner` | R2 |
| `src/perf/compose/cpu-profile.ts:50` | provider context 传 runner | R2 |
| `src/perf/dispatch.ts:209` | provider offCpu context 传 runner | R2 |
| `src/perf/analysis/analyzer.ts:127` | 增加 `get commandRunner()` | R2 |
| `src/perf/compose/*.ts`（10 个工作流） | deps 增加 runner 并透传 | R3 |
| `src/perf/analysis/analyzer.ts:210-250` | `buildCompose` 全量传 runner | R3 |
| `src/perf/watch.ts:328` | GcMonitor 透传 runner；`PerfWatchOptions.runner` | R3 |
| `src/perf/capability.ts:76,189` | 新增 `resolveExecutable`；`checkPerfAvailable(runner)` | R4 |
| `src/perf/profilers/{jvm,go,python,php,ruby,dotnet,rust}.ts` | 工具解析改 `resolveExecutable` | R4 |
| `src/perf/analysis/{cpu,native/*}.ts`、`tools/*.ts` | 同上 | R4 |
| `src/perf/dispatch.ts:33-73` | `REMOTE_SUPPORT` 表 + `unsupportedRemoteError` | R5 |
| `src/sdk/perf/client.ts:163` | 守卫分层（ssh/daemon/endpoint） | R5 |
| `src/perf/__tests__/dispatch.test.ts` | 默认值表驱动 + 守卫矩阵 | R6 |
| `src/sdk/perf/__tests__/perf-sdk.test.ts` | 全能力冒烟 + watch 守卫 | R6 |
| `src/cli/commands/perf/__tests__/shared-dispatch.test.ts`（新增） | `toDispatchOptions` 契约 | R6 |
| `tests/helpers/fake-runner.ts`（新增） | FakeRunner | R7 |
| `tests/e2e/scenarios/perf/{runner-injection,real-toolchain,ssh-runner}.test.ts`（新增） | L1–L3 | R7 |
| `tests/daemon-e2e/perf-runner.test.ts`（新增） | L4 | R7 |
| `src/sdk/debugger.ts:49` | `supportsPerf` 改从 `perf/capability.js` 导入 | R8 |
| `src/sdk/debugger.ts:1710` / `src/sdk/index.ts:109` | 新增 `perfAsync()`；根入口导出策略 | R8 |
| `src/sdk/perf/target.ts:63-250` | 引入 schema 解析（compat 默认） | R9 |
| `src/sdk/perf/target-schema.ts`（新增） | Zod schema | R9 |

## 附录 B：与第一阶段及测试文档的映射

| 本方案 | 第一阶段 | 前置测试文档 |
| ---- | ---- | ---- |
| R1 | T7（远端文件读取部分） | §4.1、§3.1 |
| R2 | T7（provider 部分） | §2.2、§4.2 |
| R3 | T7（compose 部分） | §2.2、§4.3 |
| R4 | T7（工具探测，第一阶段未覆盖的新发现） | §2.1、§3.1 |
| R5 | T4 延伸 | §1.4、§3.3 |
| R6 | T6 延伸 | §1.1–1.5 |
| R7 | — | §2.1–2.3、§3.1–3.3 |
| R8 | T9 | §4.4 |
| R9 | T10 | §4.5 |