# py client（DAP 链路）问题清单与修改方案

> 分析基线：main 分支（2026-12）。范围覆盖 `src/protocol/py-debug/`、`src/protocol/dap/`（py-debug 的实际实现基类与传输层）以及 Python e2e 测试。本文档记录完整问题清单、修改方案与落地状态。

## 一、实现架构回顾

py client 采用"DAP 共享基类 + Python 薄壳"分层：

```
DebugPyClient (src/protocol/py-debug/client.ts)      ← Python 特化薄壳
    └── BaseDAPClient (src/protocol/dap/client.ts)   ← DAP 协议核心
            └── DAPTransport (src/protocol/dap/transport.ts) ← TCP 分帧传输
```

配套：协议注册（`py-debug` / `debugpy` 双别名）、daemon 托管启动（`python3 -m debugpy --listen ... --wait-for-client`）、单测 + 7 个 e2e 场景。整体架构合理，本文档只记录缺陷修复，不做结构调整。

## 二、问题清单

| # | 严重度 | 位置 | 问题 |
|---|--------|------|------|
| P1 | 🔴 高 | `dap/transport.ts` `onData` | UTF-8 多字节字符分帧损坏 + 字节/字符长度混淆 |
| P2 | 🔴 高 | `dap/client.ts` 断点路径解析 | `file:line` 解析不兼容 Windows 盘符路径 |
| P3 | 🟡 中 | `dap/client.ts` `locals()` | scope 名匹配脆弱，debugpy 返回 `Locals` 而非 `Local` |
| P4 | 🟡 中 | `dap/client.ts` `toLocalThreadId`/`toDAPThreadId` | `threadMap` 无用间接层；`toDAPThreadId` NaN 回退产生无效 threadId |
| P5 | 🟡 中 | `dap/transport.ts` `onEvent` | 同名事件 handler 静默覆盖 |
| P6 | 🟡 中 | `py-debug/client.ts` | `getPythonVersion` 依赖目标 frame 已 import `sys`；`version()` 始终返回 `runtimeVersion: "N/A"` |
| P7 | 🟢 低 | `dap/transport.ts` `onData` | JSON 解析失败静默丢弃，无诊断信号 |
| P8 | 🟢 低 | `dap/client.ts` `waitForEventChange` | 冗余的双 `setTimeout` 占位写法 |
| P9 | 🟢 低 | `tests/e2e/scenarios/python/launch.test.ts` | 随机端口区间可能与占用端口冲突 |

## 三、问题详情与修改方案

### P1（🔴）：transport 分帧在多字节内容下损坏/卡住

**根因**（两处叠加）：

1. `onData` 直接 `this.rawBuffer += chunk.toString("utf-8")`——TCP 分块可能在 UTF-8 多字节字符中间切断，`toString` 将半截字符替换为 U+FFFD，JSON 损坏；
2. `Content-Length` 是**字节数**，而 `rawBuffer.length` 是 JS **字符数**。含中文的 Python 变量值/源码路径中字符数 < 字节数，`rawBuffer.length < bodyStart + contentLength` 恒为 true → 完整到达的消息被扣住不解析，直到下一条消息到来才触发。对低流量的 stop 事件可能导致事件延迟甚至超时。

**修改方案**：将累积缓冲改为 `Buffer`，按字节偏移查找 `\r\n\r\n` 边界（`Buffer.indexOf` 支持字符串搜索），仅在消息完整时对 body 做 `subarray(...).toString("utf-8")`：

```typescript
private rawBuffer: Buffer = Buffer.alloc(0);

private onData(chunk: Buffer): void {
  this.rawBuffer = this.rawBuffer.length === 0
    ? chunk
    : Buffer.concat([this.rawBuffer, chunk]);
  for (;;) {
    const headerEnd = this.rawBuffer.indexOf("\r\n\r\n");
    if (headerEnd === -1) break;             // header 未完整
    const header = this.rawBuffer.subarray(0, headerEnd).toString("utf-8");
    const match = header.match(/Content-Length:\s*(\d+)/i);
    // ... Content-Length 解析与防护保持
    if (this.rawBuffer.length < bodyStart + contentLength) break; // body 未完整（字节级判断）
    const body = this.rawBuffer.subarray(bodyStart, bodyStart + contentLength).toString("utf-8");
    this.rawBuffer = this.rawBuffer.subarray(bodyStart + contentLength);
    // JSON.parse + dispatch
  }
}
```

同时（P7）：`JSON.parse` 失败时递增 `malformedMessageCount` 计数器并暴露只读 getter，不再完全失明；`close()` 时清空缓冲。

**验证**：新增 transport 单测——用两个 chunk 将含中文的 JSON 消息从多字节字符中间切开，断言消息仍能被完整解析且计数为 0；再发送损坏 body，断言计数递增。

### P2（🔴）：Windows 盘符路径被 `lastIndexOf(":")` 错误切分

**根因**：`C:\app.py:10` 经 `location.lastIndexOf(":")` 切成 `sourcePath="C"`、`line=10`（碰巧行号正确但源路径错误）；`C:\app.py`（无行号）切成 `sourcePath="C"`、`line=NaN` 回退 1。setBreakpoint / removeBreakpoint / enable / disable / resolveDAPBreakpoints 五处重复同一模式。

**修改方案**：提取共享 helper `parseFileLocation(location)`，检测 `/^[A-Za-z]:/` 盘符前缀后从盘符冒号之后搜索最后一个冒号：

```typescript
protected parseFileLocation(location: string): { sourcePath: string; line: number } {
  // On Windows drive-letter paths ("C:\app.py:10"), the first colon belongs
  // to the drive letter; start searching after it.
  const start = /^[A-Za-z]:/.test(location) ? 2 : 0;
  const colonIndex = location.lastIndexOf(":");
  if (colonIndex < start) {
    return { sourcePath: location, line: 1 };
  }
  const sourcePath = location.substring(0, colonIndex);
  const line = parseInt(location.substring(colonIndex + 1), 10);
  return isNaN(line) ? { sourcePath, line: 1 } : { sourcePath, line };
}
```

五处调用点统一替换。行为兼容性：POSIX 路径解析结果与原实现一致；`C:\app.py` 类输入从错误结果修复为正确结果。

**验证**：新增 `parseFileLocation` 行为单测（POSIX 有/无行号、Windows 盘符有/无行号）。

### P3（🟡）：locals() 的 scope 名匹配脆弱

**根因**：`scopes.find(s => s.name === "Local")`——debugpy 返回的 scope 名是 `Locals`（复数），精确匹配永远失败，实际靠 `scopes[0]` 兜底数组顺序凑巧工作，且 `Globals` scope 永远不可达。

**修改方案**：改为大小写不敏感的前缀匹配，保持"找不到时回退第一个 scope"的兼容行为：

```typescript
const localScope =
  scopesBody.scopes.find((s) => s.name.toLowerCase().startsWith("local")) ??
  scopesBody.scopes[0];
```

**验证**：BaseDAPClient 单测新增 locals 链路用例（mock transport 返回 `Locals`/`Globals` 双 scope），断言命中 `Locals`。

### P4（🟡）：threadMap 无用间接层 + NaN 回退

**根因**：`toLocalThreadId` 生成的 local id 就是 `String(dapThreadId)`，`threadMap` 的双向映射是恒等映射；`toDAPThreadId` 的"搜索 map"分支永远命中恒等值。更严重的是两级查找都失败时 `return directId` 会返回 `NaN`，把无效 threadId 静默传给 DAP request。

**修改方案**：删除 `threadMap`/`nextThreadID` 与 close() 中的清理调用；`toLocalThreadId` 直通 `String(dapThreadId)`；`toDAPThreadId` 解析失败时抛 `inputError`（复用 `ErrorCodes.InvalidThreadId`），符合项目"invalid user input → InputError"规范，消除 NaN 外泄。

**验证**：现有 client.test.ts 全量回归；新增非法 threadId 抛错用例。

### P5（🟡）：onEvent 同名 handler 静默覆盖

**根因**：`eventHandlers` 为 `Map<string, handler>`，重复 `onEvent("stopped", ...)` 覆盖前一个 handler 且无任何信号。

**修改方案**：改为 `Map<string, Array<handler>>`，重复注册追加（同一 handler 引用去重）；`offEvent(event)` 保持删除该事件全部 handler 的语义；dispatch 时按序遍历。对现有调用者（每次 connect 新建 transport、注册一次）行为不变。

**验证**：transport 单测新增多 handler 注册/分发顺序用例。

### P6（🟡）：Python 特化层价值不足

**根因**：
1. `getPythonVersion` evaluate `sys.version`——目标 frame 未 import `sys` 时失败，静默返回 `"unknown"`；
2. `version()` 基类实现返回 `runtimeVersion: "N/A"`，明明连接后可通过 evaluate 获取真实 Python 版本。

**修改方案**：
1. `getPythonVersion` 改用 `__import__('sys').version`（builtin `__import__` 不依赖 frame 上下文的 import 状态），保留尽力而为的 `"unknown"` 回退；
2. `DebugPyClient` override `version()`：先取基类元数据，再尝试 `getPythonVersion()`，成功则以真实版本覆盖 `runtimeVersion`，失败保持基类结果（未连接时安全回退）。

**验证**：py-debug client 单测回归（未连接调用 `version()` 不抛错、返回回退值）。

### P8（🟢）：waitForEventChange 冗余双 setTimeout

**根因**：先 `setTimeout(() => {}, 0)` 占位再立即重赋值，纯冗余分配。

**修改方案**：waiter 结构改为 `{ wake }`，用可变局部变量持有 timer。等待者唤醒/超时语义不变。

### P9（🟢）：e2e 随机端口冲突

**根因**：`5680 + random(900)` 纯随机区间可能与本机占用端口冲突，产生偶发 flaky。

**修改方案**：在 `tests/e2e/fixtures/python-launch.ts` 增加 `getFreePort()` helper（监听 0 号端口取内核分配值后释放），python 场景测试统一改用。接受"取号与复用之间"的极小 TOCTOU 窗口——仍显著优于纯随机区间。

## 四、明确不在本次范围（遗留项）

| 项 | 原因 |
|---|------|
| attach 模式 entry pause | 需要与 debugpy 协商 break-on-connect 语义，涉及协议行为变更，独立设计 |
| `justMyCode` 默认值文档化 | 纯文档任务，随下次文档批量更新 |
| 反向请求（runInTerminal 等）支持 | 当前 `supportsRunInTerminalRequest: false` 自洽，需求出现时再扩展 |
| DAP body 的 zod 化 | 大范围类型重构，收益/风险比不高，维持手写断言 |

## 五、落地状态

| # | 状态 | 涉及文件 |
|---|------|----------|
| P1 | ✅ 已落地 | `src/protocol/dap/transport.ts` |
| P2 | ✅ 已落地 | `src/protocol/dap/client.ts` |
| P3 | ✅ 已落地 | `src/protocol/dap/client.ts` |
| P4 | ✅ 已落地 | `src/protocol/dap/client.ts` |
| P5 | ✅ 已落地 | `src/protocol/dap/transport.ts` |
| P6 | ✅ 已落地 | `src/protocol/py-debug/client.ts` |
| P7 | ✅ 已落地 | `src/protocol/dap/transport.ts` |
| P8 | ✅ 已落地 | `src/protocol/dap/client.ts` |
| P9 | ✅ 已落地 | `tests/e2e/fixtures/python-launch.ts`、`tests/e2e/scenarios/python/launch.test.ts` |

回归验证：`npm run typecheck`、`npm run lint`、`npm test`（py-debug 与 dap 相关单测全量）。
