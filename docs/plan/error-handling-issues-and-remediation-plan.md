# 错误处理体系问题清单与修改方案

> 分析基线：main 分支（2026-12）。本文档记录错误处理体系的完整问题清单、修改方案与落地状态。

## 一、现状梳理

项目共有 7 个自定义错误类，实际构成 4 套并行体系：

| 体系 | 错误类 | 码风格 | 所在层 |
|---|---|---|---|
| A | `APIError`（`ErrorType` 5 分类 + 数值码 2xxx~6xxx） | 数值码 | `protocol/`（约 244 处使用）+ 配置校验 |
| B | `PerfError`（17 个 `perf.*` 字符串码 + `suggestions[]`） | 字符串码 | `perf/` 独立域 |
| C | `DaemonError` / `LaunchError` / `IpcCommandError` | 字符串码 | `daemon/` + `ipc/` |
| D | `AssertionError` / `PerfAssertionError` | 无码 | SDK 断言 |

各层处理链路：

- 协议层：JDWP 错误码经 `mapJDWPError` 映射为内部码，统一 `handleProtocolError` 抛出；Zod 配置校验失败转为 `APIError(InputError)`。
- daemon 服务端：`handleRequest` 统一 try/catch，返回 `{ok:false, error:{code, message}}`。
- daemon 客户端：超时/断连以 `DaemonError` reject 全部 pending 请求。
- CLI 层：命令级 try/catch → `writeError()` → `process.exitCode = 1`；顶层 `runCli` 兜底。
- 结构化错误 vs 裸 `throw new Error` ≈ 572 : 54（约 91% 结构化）。

## 二、问题清单

### P1（高危）daemon IPC 边界错误语义丢失

- 服务端只保留 `IpcCommandError` 的 code，其余一律降级为 `internal_error`（`src/daemon/server.ts` `handleRequest`）。
- 协议层 `APIError{type, code, context}`（244 处）穿越 daemon 边界后 type/code/context 全部丢失。
- 客户端将错误重建为 `DaemonError(code ?? "unknown")`（`src/daemon/client.ts`），上层无法区分 input/connection/protocol 错误。
- 后果：daemon 模式与非 daemon 模式行为不一致；SDK/CLI 无法做针对性重试与提示。
- 讽刺点：`APIError.toJSON()` 已存在却未用于 IPC 序列化。

### P2（中）错误体系碎片化、无公共守卫

- 同义错误三种表示：`InvalidInput`(3002 数值) / `"invalid_input"`(daemon) / `"perf.invalid_input"`(perf)。
- 5 个错误类没有公共基类或守卫函数，跨域判断只能逐个 `instanceof`。
- `DaemonError` / `LaunchError` / `IpcCommandError` 缺少 `toJSON()`，与 `APIError`、`PerfError` 不对齐。

### P3（中）SDK/session 层裸 Error 暴露给公开 API

- `src/sdk/debugger.ts` 17 处裸 `throw new Error`（"Already connected"、"No active debug session"、"Session not found" 等）。
- `src/session/manager.ts` 4 处裸 Error。
- SDK 是对外公开面（package.json 大量子路径导出），错误类型契约不明确，下游无法按类型分支处理。

### P4（高危）CLI 错误输出工程细节缺陷

- `writeError` 写 **stdout 而非 stderr**（`src/cli/formatter.ts`），管道场景（如 `dap --json threads | jq`）错误会混入数据流。
- JSON 模式错误仅 `{type:"error", message}`，未携带 code/type。
- exit code 粗糙：一律 1，未按 `ErrorType` 区分，脚本/CI 无法按错误类别分支。

### P5（低）文档脱节与约定缺失

- `docs/error-handling-migration.md` 全文是 Go 语言迁移计划（`pkg/errors`、cobra、`go test`），与当前 TypeScript 代码库完全无关，属旧版遗留文档，会误导贡献者。
- `AGENTS.md` 仅约定"配置校验错误抛 APIError(InputError)"一条，未覆盖"何时用裸 Error vs APIError"、"daemon 边界错误序列化"、"CLI 错误输出流"等关键场景。

## 三、修改方案与落地状态

| 编号 | 方案 | 涉及文件 | 状态 |
|---|---|---|---|
| P1 | IPC 错误响应扩展 `{errorType, errorCode, context}` 可选字段；服务端序列化 `APIError`，客户端按字段重建 | `src/daemon/protocol.ts`、`src/daemon/server.ts`、`src/daemon/client.ts`、`src/protocol/errors.ts` | ✅ 已落地 |
| P2 | 在 `protocol/errors.ts` 增加结构化守卫（`isApiErrorLike` / `isPerfErrorLike`）与 `formatErrorSummary`；daemon 错误类补 `toJSON()` | `src/protocol/errors.ts`、`src/daemon/client.ts`、`src/daemon/launch.ts`、`src/ipc/commands.ts` | ✅ 已落地 |
| P3 | SDK/session 层裸 Error 改为 `APIError(InputError/CommandError)`，消息文本保持不变 | `src/sdk/debugger.ts`、`src/session/manager.ts` | ✅ 已落地 |
| P4 | `writeError` 改写 stderr 并支持结构化 detail；新增 `writeCliError` 统一识别 `APIError`/`PerfError` 并按 ErrorType 映射 exit code；命令层批量替换 | `src/cli/formatter.ts`、`src/cli/index.ts`、`src/cli/commands/**` | ✅ 已落地 |
| P5 | 删除过时 Go 迁移文档；AGENTS.md 新增 Error Handling 约定章节 | `docs/error-handling-migration.md`（删除）、`AGENTS.md` | ✅ 已落地 |

### Exit code 映射约定（P4）

| ErrorType | Exit code | 含义 |
|---|---|---|
| input | 1 | 用户输入/参数错误 |
| connection | 2 | 连接失败/断连/超时 |
| protocol | 3 | 调试协议错误 |
| command | 4 | 命令执行失败（资源不存在等） |
| internal | 5 | 未分类内部错误 |

### IPC 错误载荷扩展（P1，向后兼容）

```ts
error?: {
  code: string;                       // 既有字段，daemon 层字符串码
  message: string;                    // 既有字段
  errorType?: ErrorType;              // 新增：APIError.type（数值/字符串枚举）
  errorCode?: number;                 // 新增：APIError.code 数值码
  context?: Record<string, unknown>;  // 新增：APIError.context
};
```

客户端收到 `errorType` 时重建 `APIError`（结构化语义保留），否则按旧逻辑生成 `DaemonError`，老版本 daemon 服务器与新版客户端互相兼容。

## 四、后续计划（未在本轮落地）

1. `PerfError` 穿越 IPC 的序列化（当前 perf 命令主要在本地进程执行，暂无跨进程需求）。
2. 为 `writeCliError` 的输出格式补充 e2e 快照断言。
3. 考虑为 `AssertionError` 系列补充 `detail` 的 JSON 序列化。
