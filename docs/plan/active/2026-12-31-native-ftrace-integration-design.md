# 原生内核追踪（ftrace）集成细化方案

状态：**已实施（P0）**（2026-12-31）
范围：在 `src/perf` 原生域新增 `native.ftrace` 能力，以“优先封装现成 CLI”的方式接入 Linux ftrace；并对齐既有一致性约束（catalog / recipe / dispatch / REMOTE_SUPPORT / doctor / security / CLI）。
关联文档：`docs/perf/README.md`、`docs/architecture/perf-domain.md`、`docs/analysis/2026-12-15-native-debugging-perf-integration-analysis.md`。

## 一、背景与结论

前序分析确认：仓库此前**未集成 ftrace**（全仓 `\bftrace\b` 命中 0，`trace-cmd`/`trace.dat` 均不存在）。系统级内核追踪实际由 `perf trace`（syscall 时间线）+ `bpftrace`/`bcc`（eBPF）+ `strace`/`ltrace`（ptrace）承担，ftrace 独有场景（`function`/`function_graph` 函数级追踪）缺失。

本方案的核心取向：**优先封装现成 CLI，仅做高层封装，不碰内核底层**，以控制维护成本。

## 二、全部决策点的最终决策

| 编号 | 决策点 | 最终决策 | 理由 |
| --- | --- | --- | --- |
| D1 | ftrace 后端选择 | **首选 `trace-cmd`**（ftrace 官方事实标准前端）；降级链 `native.ftrace` → `native.perf.trace` → `syscall.summary` | 现成 CLI、稳定文本/产物，符合“高层封装” |
| D2 | 是否自研底层 | **不自研**：不直读 `/sys/kernel/tracing`、不实现 `perf_event_open`、不写内核模块 | 内核接口演进快、权限复杂、维护成本高 |
| D3 | 抽象层级 | **P0 不引入通用插件框架**：新增 `FtraceOps` 协作者 + `tools/trace.ts` + `parsers/native/trace-cmd.ts`，复用现有 catalog/dispatch/analyzer/runner/security；多后端 registry 列为 P2 可选 | 避免过度设计，最小可验证闭环 |
| D4 | 能力命名与形态 | 新增单能力 **`native.ftrace`**，`--tracer function|function_graph`，默认 `function_graph` | 覆盖 ftrace 高频场景，选项简洁 |
| D5 | 结果类型 | 新增 **`FunctionTrace`**（受控结果类型，登记 `PERF_RESULT_KINDS`），字段：`tool/tracer/durationMs/totalEvents/functions[{name,calls,totalMs,selfMs}]` | 与受控 vocabulary 对齐，可被报告/SDK 消费 |
| D6 | 前置依赖声明 | `PerfRequirement` 新增 **`trace-cmd`、`tracefs`**（并登记 `cap_bpf` 备用）；`native.ftrace.requires=["trace-cmd","tracefs"]`；顺带为 `native.perf.trace.requires` 补 **`tracefs`** | 修复“元数据漏依赖”一致性问题 |
| D7 | 安全闸门 | `native.ftrace` 标记 `destructive: true`；`security.ts` 中 `trace-cmd` 开销 `high`；执行前 `requireConsent("trace-cmd")`（`allowDestructive + --yes` 双闸门） | function_graph 高开销，禁止绕过 |
| D8 | 远端语义 | `REMOTE_SUPPORT["native.ftrace"] = { ssh:true, daemon:true, runner:true }`（命令型 stdout，无需回读产物） | 与 `native.perf.trace` 一致 |
| D9 | 采样取消模型 | `trace-cmd record ... -- sleep N` 有界执行（与现有 perf 记录一致），report 在同一 runner 上执行 | 复用具名行为，低风险 |
| D10 | 解析器鲁棒性 | 纯函数解析 `trace-cmd report` 文本：按 `函数 {` / `函数();` / `}` 维护调用栈，闭合时以时间戳差计算 total/self；`function` 追踪行 `callee <- caller` 计次；**无任何行匹配时抛 `OutputParseError`** 并给出 tracefs/权限建议 | 解析器是唯一易变点，用 fixture 锁定 |
| D11 | 一致性登记 | 同步登记：`CAPABILITY_ORDER`、`CAPABILITY_RECIPES`、`DEFAULT_TOOLS`、`OVERHEAD_LEVELS`、`HANDLERS`、`RUNTIME_TOOLS.native` | 由一致性单测守护 |
| D12 | 部署/权限前置 | `doctor` 增加 `tracefs`、`BTF` 预检；`native` 运行时工具列表加入 `trace-cmd` | 让“能否运行”在 doctor 阶段可见 |

## 三、调用链（与现有分层一致）

```
CLI: dap perf run native.ftrace --pid <pid> --tracer function_graph --duration 5s
  -> catalog/capabilities/native.ts        native.ftrace 条目
  -> dispatch/handlers/native.ts           handleNativeFtrace
  -> analysis/native/ftrace-ops.ts          FtraceOps.ftrace()
  -> tools/trace.ts                         runTraceCmdRecord / runTraceCmdReport
  -> parsers/native/trace-cmd.ts            parseTraceCmdReport -> FunctionTrace
  -> runners/runner.ts                      无 shell spawn / 超时 / 取消
```

## 四、改动文件清单

新增：

- `src/perf/tools/trace.ts`：`trace-cmd record/report` 封装，前置探测与错误映射。
- `src/perf/parsers/native/trace-cmd.ts`：`trace-cmd report` 文本 → `FunctionTrace`。
- `src/perf/analysis/native/ftrace-ops.ts`：`FtraceOps` 协作者（consent/编排/清理）。
- `src/perf/parsers/__tests__/trace-cmd.test.ts`：解析器 fixture 单测。
- `src/perf/__tests__/dispatch-native-ftrace.test.ts`：dispatch 路由单测。

修改：

- `src/perf/types/profile.ts`：新增 `FunctionTrace`。
- `src/perf/catalog/definition.ts`：`PERF_RESULT_KINDS` 增 `FunctionTrace`；`PerfRequirement` 增 `trace-cmd`/`tracefs`/`cap_bpf`。
- `src/perf/catalog/capabilities/native.ts`：新增 `native.ftrace`；`native.perf.trace` 的 requires 补 `tracefs`。
- `src/perf/catalog/entries.ts`：`CAPABILITY_ORDER` 增 `native.ftrace`。
- `src/perf/catalog/recipes.ts`：新增 `native.ftrace` recipe。
- `src/perf/tools/registration.ts`：注册 `trace-cmd` 工具。
- `src/perf/security.ts`：`OVERHEAD_LEVELS` 增 `trace-cmd: high`。
- `src/perf/analysis/native/index.ts`：接入 `FtraceOps.ftrace()`。
- `src/perf/dispatch/handlers/native.ts`：新增 `handleNativeFtrace`。
- `src/perf/dispatch/handlers/index.ts`：注册 `native.ftrace`。
- `src/perf/dispatch.ts`：`REMOTE_SUPPORT` 增 `native.ftrace`；`DispatchOptions` 增 `tracer`。
- `src/perf/diagnostics/doctor.ts`：`RUNTIME_TOOLS.native` 增 `trace-cmd`；新增 `tracefs`/`BTF` 预检。
- `src/cli/commands/perf/options.ts` / `run.ts` / `shared.ts`：新增 `--tracer` 选项与映射。

## 五、非目标

- 不直连 tracefs、不实现内核探针、不内置安装第三方工具。
- 不在本批次重构既有的 `bpftrace` 双实现（列为后续 P1 收口）。
- 不改动 JVM/Go/Python/Node/dotnet/ruby/php 的任何既有行为。

## 六、风险与对策

| 风险 | 对策 |
| --- | --- |
| `trace-cmd` 参数在不同版本存在差异（如 `-P <pid>`） | 封装集中在 `tools/trace.ts` 单点；解析器用 fixture 锁定；缺件返回 `tool_not_found` |
| tracefs 未挂载 / 权限不足 | 前置/失败均映射 `PermissionDenied` 并给出 tracefs、CAP_SYS_ADMIN/root 建议；doctor 预检 |
| 解析器格式漂移 | 纯函数 + fixture 快照；空结果抛结构化 `OutputParseError` |
| 受控枚举遗漏 | `PERF_RESULT_KINDS`/`PerfRequirement` 登记，一致性单测强校验 |

## 七、验收

- `dap perf list` 出现 `native.ftrace`，`dap perf doctor` 显示 `trace-cmd`/`tracefs` 状态。
- `native.ftrace` 经 `dispatchPerfCapability` 路由到 `analyzer.native.ftrace`；无 target 时 `invalid_target`；缺件时 `tool_not_found`。
- `npm run typecheck && npm run lint && npm test` 全绿。
- 解析器 fixture 覆盖 `function_graph` 嵌套与 `function` 计次两类样例。
