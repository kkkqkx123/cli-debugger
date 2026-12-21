# 输出格式化体系收敛方案 · P1 阶段（2026-12-21）

> 前序：P0 见 [`2026-12-21-output-formatting-consolidation-design.md`](./2026-12-21-output-formatting-consolidation-design.md)。
> 本文档记录 P0 结束后的剩余任务及其最终实现。本阶段**不保留任何兼容层**：对外输出契约直接切换到新形态，旧形态全部删除。

## 0. 剩余任务界定（基于 `dfe40bc`）

`dfe40bc update output formatting p0` 已交付 P0 的 T1–T4，逐项核验无遗漏（`format-core` 已建，`cli/formatter.ts`、`sdk/format`、`perf/output/report.ts`、`markdown/table.ts`、`perf/commands/shared.emitTable` 均已接入）。剩余任务为 P0 文档 §4「P1」的三项：

- **R1** JSON 输出契约统一
- **R2** `chalk` 依赖处置
- **R3** perf 结果类型化

以下为最终实现（无兼容层）。

---

## 1. R1：JSON 输出契约统一（统一为 NDJSON 事件流）

### 1.1 现状问题

`--json` 下各写出函数形态不一：`writeContext` 输出裸 JSON 文档、`writeTable` 输出裸 JSON 数组，而 `writeResult`/`writeMessage`/`writeSuccess`/`writeSummary`/`writeError` 输出带 `type` 的 NDJSON 事件。同一命令内混用（如 `context` 非 quiet 用裸对象、`--quiet` 用事件；`eval` 混用 message/table/result），脚本无法用统一解析器消费。

### 1.2 最终设计：单一 NDJSON 事件契约

**取消"裸 JSON 文档/数组"这种形态。`--json` 模式下一律输出 NDJSON 事件，每行一个带 `type` 判别字段的 JSON 对象。** 不再提供 `--format` 选项，也不保留任何旧形态或兼容分支。

事件联合类型（`src/cli/formatter.ts`）：

```ts
export type CliEvent =
  | { type: "context"; context: Record<string, unknown> }
  | { type: "table"; headers: string[]; rows: Array<Record<string, string>> }
  | { type: "summary"; [key: string]: unknown }
  | { type: "result"; key: string; value: unknown }
  | { type: "message"; message: string }
  | { type: "success"; message: string }
  | { type: "error"; errorType?: string; code?: string; message: string };
```

约定：每行一个 JSON 对象、必有 `type`、UTF-8 以 `\n` 结尾。`context/table/summary/result/message/success` 写 stdout；`error` 写 stderr，`stdout` 保持干净以供管道。

### 1.3 实现要点（`src/cli/formatter.ts`）

- 新增 `emitEvent(event: CliEvent)`：`process.stdout.write(JSON.stringify(event) + "\n")`，作为唯一机器输出出口。
- `writeContext`：`mode === "json"` 时 `emitEvent({ type: "context", context: buildJsonContext(...) })`；`buildJsonContext` 负责字段筛选/裁剪/脱敏并返回上下文对象。删除原裸文档输出函数 `writeJsonContext`。
- `writeTable`：`mode === "json"` 时 `emitEvent({ type: "table", headers, rows })`（`rows` 为 `header→cell` 对象数组）。
- `writeMessage`/`writeSuccess`/`writeResult`/`writeSummary`：统一走 `emitEvent`，不再自定义 stringify。
- `writeError`：不变（stderr 事件）。
- CLI 入口仍使用既有 `--json` 开关驱动 `context.outputMode`，不新增 flag、不新增弃用提示。

### 1.4 影响与测试

- 机器读取方需按事件 `type` 分派（破坏性变更，本阶段有意为之）。
- 更新 `src/cli/__tests__/formatter.test.ts`、`format-parity.test.ts` 中针对裸 JSON 的断言，改为解析事件（`parsed.context` / `parsed.rows`）。
- 新增 `src/cli/__tests__/ndjson-format.test.ts`：断言 `context`/`table`/`result` 事件形态。

---

## 2. R2：删除 `chalk` 依赖

- `chalk` 列为 `dependencies` 但 `src/` 零引用；颜色全部为手写 ANSI（`useColor()`/`stripAnsi()`）；仓库无 lockfile。
- 从 `package.json` 删除 `"chalk": "^5.6.2"`。无 lockfile 需同步。
- 零行为风险，纯依赖清理。

---

## 3. R3：perf 结果类型化（P1a）

### 3.1 现状问题

`renderResultMarkdown(kind, value: unknown)` 通过 `NAMED_ARRAYS` 的 `nameFields`/`valueFields` 候选列表「猜」字段；字段改名会静默退化为 `JSON.stringify(entry).slice(0,40)`，语义丢失。`src/perf/types/result.ts` 已有强类型结果（`CpuProfileResult.hotSpots`、`HeapDiffResult.growth`、`CpuDiffResult.added/removed/changed`）却未被渲染层使用。

### 3.2 设计：显式类型化渲染规格

新增 `src/perf/output/markdown/registry.ts`：

```ts
export interface RenderSection {
  key: string;                          // 结果数组字段名
  title: string;                        // 小节标题
  toCells: (row: unknown) => [string, string]; // 显式字段访问，编译期校验
}
export interface ResultRenderSpec { sections: RenderSection[]; }
export function renderSection(section: RenderSection, value: unknown[], top: number): string[];
export const RESULT_RENDER_SPECS: Record<string, ResultRenderSpec>; // kind -> spec
```

- `toCells` 将行 `as` 到具体结果类型（如 `CpuProfileResult["hotSpots"][number]`），字段访问（`r.symbol`、`r.bytesDelta`）由编译器校验，**字段改名即编译失败**，不再静默丢数据。
- P1a 覆盖三个已具强类型的核心能力：`cpu.profile`(hotSpots)、`mem.diff`(growth)、`cpu.diff`(added/removed/changed)。其余 kind 继续由通用 `NAMED_ARRAYS` 规则渲染（该规则是当前所有 kind 的默认渲染器，非兼容层），渲染输出保持一致。

### 3.3 接入（`src/perf/output/markdown/index.ts`）

`renderResultMarkdown` 在 `verbosity !== "minimal"` 时先按 `kind` 命中 `RESULT_RENDER_SPECS`，用 `renderSection` 渲染其 sections 并跳过同名 `NAMED_ARRAYS` key；未注册 kind 由 `NAMED_ARRAYS` 通用规则渲染。

### 3.4 测试

- 新增 `src/perf/output/__tests__/registry.test.ts`：覆盖各内置 spec 的标题/列/字节格式化/截断提示/非对象跳过。
- 既有 `markdown.test.ts`/`table-sections.test.ts` 必须保持绿（渲染一致性护栏）。

### 3.5 后续（P1b，不在本轮）

扩展 registry 至 `benchmark`/`io`/`lock`/`memory` 等，逐步以显式 spec 覆盖全部 kind。

---

## 4. 验证

- `npm run typecheck`、`npm run lint` 通过；
- `npm test`（确定性单测）全绿：`cli/__tests__/{formatter,format-parity,ndjson-format}.test.ts`、`perf/output/__tests__/*`（含新增 `registry.test.ts`）。

## 5. 影响面

- 修改：`src/cli/formatter.ts`、`src/perf/output/markdown/index.ts`、`package.json`、`src/cli/__tests__/{formatter,format-parity}.test.ts`。
- 新增：`src/perf/output/markdown/registry.ts`、`src/perf/output/__tests__/registry.test.ts`、`src/cli/__tests__/ndjson-format.test.ts`。
- 不改变对外 flag（继续使用 `--json`），但 `--json` 输出形态统一为 NDJSON 事件。
