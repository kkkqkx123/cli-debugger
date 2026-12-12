# SDK 缺口补充实施方案

状态：**本轮实施**（2026-12-12）
关联文档：`docs/plan/sdk-api-style-refinement.md`（Phase 1 已实施；Phase 2 为破坏性规划项，不在本轮范围）

## 一、背景

SDK 公共 API 盘点（`Debugger` / `PerfClient` / 子模块 / 协议层 / Python 客户端）发现以下缺口，按优先级排序处理：

1. **反向调试为占位实现**：`supportsReverseDebugging()` 已能探测 `supportsFeature("reverse")`，但 `reverseContinue()` / `stepBack()` 恒抛 `UnsupportedCommand`；DAP 层既未解析适配器的 `supportsStepBack` 能力位，也未实现对应请求。
2. **Python 客户端 parity**：Phase 1 已完成 `set_breakpoint`（`bp_type` / `hit_count`）与 `connect_timeout_ms` 参数对齐，但缺少方法映射矩阵与守护测试；完整 `Debugger` 门面仍缺失。
3. **`Symbol.asyncDispose`**：Phase 1 已落地（`src/sdk/debugger.ts`），本轮仅做回归验证。
4. **dotnet/ruby/php 支持级别未明确**：三个协议均为 36 行的最小 DAP 封装，与 jdwp/dlv/lldb/debugpy/js-debug 的支持程度未在文档中区分。

## 二、任务与实施

### T1 Python 客户端 parity 第一步

- 新增 `clients/python/PARITY.md`：`DaemonClient` 方法 ↔ TS 侧等价入口（`DaemonClient` / `Debugger`）的映射矩阵 + 能力缺口清单（无 eval/watch/assert/门面等）。
- 新增 `clients/python/tests/test_parity.py`：守护测试——矩阵中声明的每个方法必须存在于 `DaemonClient`，关键签名（`set_breakpoint` 五参、`connect_timeout_ms`）受约束；方法重命名/删除时必须同步更新 PARITY.md。
- 完整 Python 门面（`Debugger` / assert / watch 等价物）列为后续项，不在本轮。

### T2 反向调试按能力协商放行

**协议层（`src/protocol/extended.ts`）**

- `ExtendedDebugProtocol` 新增可选方法 `reverseContinue?()` / `stepBack?()`。
- `FeatureNames` 新增 `Reverse = "reverse"`；`hasFeature` 增加 typeof 回退判断（实现方法但未实现 `supportsFeature` 的自定义客户端也能被探测）。

**DAP 层**

- `dap/session.ts` `parseCapabilities`：解析适配器 `supportsStepBack` → `adapterCapabilities.supportsStepBack`。
- `dap/metadata.ts` `supportsFeature`：`reverse` 映射到 `supportsStepBack`（DAP 规范中 `stepBack` 与 `reverseContinue` 共用该能力位）。
- `dap/execution.ts`：新增 `reverseContinue()` / `stepBack()` 请求函数，与 `stepInto` / `stepOver` 相同的 fire-and-forget 模式（部分适配器延迟响应，以后续 stopped 事件驱动流程）。
- `dap/client.ts`：`BaseDAPClient` 暴露 `reverseContinue()` / `stepBack()`，适配器未声明能力时抛 `CommandError(UnsupportedCommand)`。

**SDK 层（`src/sdk/debugger.ts`）**

- `supportsReverseDebugging()`：在 `supportsFeature("reverse")` 之外增加 typeof 回退。
- `reverseContinue()` / `stepBack()`：返回类型 `Promise<never>` → `Promise<AutoContext>`（与 `stepInto` / `stepOver` 一致，旧返回类型从未产生值，无破坏）；支持时走扩展方法并维护状态机（`captureStopWatermark` → 调用 → `_state = "paused"` → `buildAutoContext`），不支持时保持原错误语义与 message 不变。

**已知限制（记录，不在本轮处理）**

- `daemon/remoteProtocol.ts` 的 `supportsFeature` 为静态白名单（同步方法无法 RPC 探测远端能力），daemon 托管会话暂不报告 reverse 能力；`invoke` 仍可透传 `stepBack` / `reverseContinue` 请求，失败以 `CommandError` 显现。待 Phase 2 事件/能力握手重构时统一。

### T3 `Symbol.asyncDispose`（已落地，回归验证项）

Phase 1 已实施：`Debugger[Symbol.asyncDispose]` 转发 `disconnect({ terminateTarget: true })`（`src/sdk/debugger.ts`），`tsconfig.json` lib 已含 `ESNext.Disposable`。本轮通过 typecheck + 单测回归确认，无代码改动。

### T4 dotnet/ruby/php 支持级别明确化

- README「项目状态」补充协议支持级别表：jdwp/dlv/lldb/debugpy/js-debug 为完整支持（有协议级 e2e 场景）；dotnet/ruby/php 为实验性（最小 DAP 封装，仅基础断点/步进/变量检查，未做协议级 e2e 验证）。
- 三个客户端类 JSDoc 补充 `@experimental` 标注。

## 三、验证

- `npm run typecheck`、`npm run lint`、`npm test`
- Python：`python -m unittest discover -s clients/python/tests -t clients/python`
- 新增单测：`src/sdk/__tests__/reverse.test.ts`（SDK 放行/拒绝/错误 message）、`clients/python/tests/test_parity.py`（矩阵守护）

## 四、兼容性说明

- `reverseContinue()` / `stepBack()` 旧形态恒抛错，调用方不可能依赖返回值；返回类型放宽为 `Promise<AutoContext>` 无破坏。
- 错误 message `"Reverse debugging is not supported by this session"` 保持不变。
- DAP 客户端在适配器未声明 `supportsStepBack` 时于协议层提前抛错，SDK 层探测（`supportsReverseDebugging()`）与调用行为一致。
- Python 客户端仅新增测试与文档，无运行时行为变化。
