# 输出格式化体系收敛方案（2026-12-21）

## 1. 背景

基于对 `main` 分支的代码分析，`cli-debugger` 将「采集」与「格式化」解耦得较彻底：
所有调试工具链先归一化到统一数据契约（`ThreadInfo`/`StackFrame`/`Variable`/
`BreakpointInfo`/`AutoContext`），再由少量渲染器输出。因此「各工具链的输出格式化」
并不按语言分化，而是分三条独立渲染链路：

| 链路 | 数据源 | 渲染器 |
| --- | --- | --- |
| 调试命令 | 各协议（JDWP/DLV/LLDB/DAP 系/dotnet/ruby/php/py-debug/js-debug）映射为统一契约 | `src/cli/formatter.ts`、`src/sdk/format/index.ts` |
| perf 分析 | 各 profiler（JVM/Go/Python/Node/native/rust/dotnet/ruby/php）产出结构化 result | `src/perf/output/`（markdown / html / report / visualize / bundle） |
| SDK perf | 复用上一条 | `src/sdk/perf/format.ts` |

现状优点是统一契约与分层清晰，但也沉淀出几处**重复实现与行为漂移**，主要集中在
裁剪、脱敏、模式匹配与表格渲染这些「纯函数」上：

- 脱敏（redaction）存在 **3 份**实现：`cli/formatter.ts`、`sdk/format/index.ts`、
  `perf/output/report.ts`。其中前两者逐字重复且**缺少 JDBC 连接串口令规则**，仅
  perf 版本包含该规则 → 同一个 `jdbc:...?password=` 串，调试输出可能漏脱敏，而
  perf 报告能脱敏，**安全语义不一致**。
- 裁剪/限制/模式匹配常量与函数在 CLI 与 SDK 两层**各存一份**
  （`truncateValue`/`normalizeLimit`/`matchesPattern`/`MAX_*` 等），靠
  `format-parity.test.ts` 少量用例兜底。
- 表格渲染存在 **4 份**：`cli/formatter.writeTable`、`sdk/format.table`、
  `perf/output/markdown/table.table`、`cli/commands/perf/shared.emitTable`。

## 2. 现状评估结论（哪些合理、哪些不合理）

**合理、应保留的：**

1. 统一数据契约 + 分层解耦，是跨语言统一输出的正解，新增协议无需改格式化层。
2. 错误走 stderr、stdout 只留数据、退出码按 `ErrorType` 映射，工程规范扎实。
3. 脱敏默认开启；perf HTML 自包含离线，缺失信号显式标 `unavailable` 而非补零。
4. **perf 的两套 Markdown 渲染是有意为之，不应强行合并**：
   - `PerfReporter.toMarkdown`（`report.ts`）面向**存档/落盘**，标题固定
     `# Performance Report`，sections 以 JSON 完整保留（`report-save.test.ts`、
     `compose.test.ts` 依赖该契约）；
   - `renderResultMarkdown`（`perf/output/markdown/`）面向 **CLI/SDK 展示**，结论优先。
   二者服务不同场景，本轮保留双轨，仅统一其共享的脱敏。

**不合理、本轮治理的：**

- 脱敏三份且不一致（安全语义风险，最高优先级）。
- 裁剪/匹配等纯函数双份重复。
- 表格渲染原语多份、样式细节各自实现。

## 3. 设计原则

1. **行为保持**：不改变任何对外 API、输出文本格式、顺序、错误码语义、存档格式。
   相同输入必须产生与改造前逐字节一致的输出（以现有单测 + 新增单测为准）。
2. **单一事实源**：把纯函数（裁剪、脱敏、模式匹配、摘要、表格）收敛到
   `src/format-core/`，CLI/SDK/perf 全部引用同一份。
3. **依赖方向不变**：`format-core` 只依赖 `types`，不反向依赖 `cli`/`sdk`/`daemon`；
   `perf` 对 `format-core` 的依赖等价于既有的「工具函数」依赖，不破坏 `perf` 独立性。
4. **聚焦、可审查**：本轮（P0）只做行为保持的纯函数收敛与脱敏统一；涉及输出契约
   变更的事项（JSON 结构、chalk 依赖）列入 P1，避免一次性引入回归。

## 4. 阶段划分

### P0（本轮实施）

| 任务 | 内容 | 风险 | 验证 |
| --- | --- | --- | --- |
| T1 新增 `src/format-core/` | `index.ts`：`MAX_OUTPUT_LINES`/`MAX_VALUE_LENGTH`/`MAX_ARRAY_PREVIEW`、`truncateValue`/`truncateLines`/`normalizeLimit`/`matchesPattern`/`isSensitiveKey`/`redactContent`/`redactValue`/`summarizeContext`；`table.ts`：`buildGridTable`/`renderMarkdownTable` | 低 | 新增 `format-core` 单测 |
| T2 `cli/formatter.ts` 收敛 | 删除本地重复纯函数与常量，改从 `format-core` 引用；`writeTable` 复用 `buildGridTable`；`summarizeContext` 从 `format-core` 重导出（保持对外符号） | 中 | `formatter.test.ts` + `format-parity.test.ts` |
| T3 `sdk/format/index.ts` 收敛 | 同上；`summary` 复用 `format-core.summarizeContext` + `redactContent`；`table` 复用 `buildGridTable` | 中 | `format.test.ts` + parity |
| T4 perf 脱敏/表格统一 | `perf/output/report.ts` 删除本地 `redactValue`/`redactString`，改为从 `format-core` 引用并重导出（保持 `../report.js` 导出契约）；`perf/output/markdown/table.table` 与 `perf/commands/perf/shared.emitTable` 复用 `renderMarkdownTable` | 中 | `report-save.test.ts`、`compose.test.ts`、`markdown.test.ts`、`table-sections.test.ts` |

#### 统一后的脱敏规则顺序（`redactContent`）

```
1. home 目录替换为 ~
2. JDBC 连接串口令：jdbc:...?...password=xxx → [redacted]   ← 本轮补齐（原 CLI/SDK 缺失）
3. 通用查询片段：?password=/token=/... → [redacted]
4. key:value 形式：password: xxx / token=xxx → [redacted]
```

该顺序与 `perf/output/report.ts` 现有实现一致，合并后 CLI/SDK 获得同等的 JDBC 规则，
消除三处漂移。

### P1（后续，不在本轮）

1. **JSON 输出契约统一**：当前 `writeContext`/`writeTable` 输出裸 JSON，而
   `writeResult`/`writeMessage`/`writeSuccess`/`writeError` 输出带 `type` 的 NDJSON
   事件。属对外脚本契约，需兼容性设计与版本说明，单独成案。
2. **chalk 依赖处置**：`chalk` 被列为运行时依赖但 `src` 中零使用（颜色全部为手写
   ANSI）。需在「删除依赖（同步更新 lockfile）」与「改用 chalk 统一颜色管理」之间
   决策，涉及打包与 `npm ci` 一致性，单独成案。
3. **perf 结果类型化**：`perf/output/markdown/sections.ts` 的 `NAMED_ARRAYS` 以字段名
   候选列表「猜」字段，字段改名会静默丢数据；应以 TS/Zod 结果契约替代。

## 5. 验证策略

- `npm run typecheck` 通过；
- `npm run lint` 通过；
- `npm test`（确定性单测）全绿，重点覆盖：
  `cli/__tests__/formatter.test.ts`、`cli/__tests__/format-parity.test.ts`、
  `sdk/format/__tests__/format.test.ts`、`perf/output/__tests__/*`、
  `perf/__tests__/compose.test.ts`，以及新增 `format-core/__tests__/format-core.test.ts`；
- 交付物为可 `git apply` 的 patch（行为保持，逐 hunk 可审查）。

## 6. 影响面

- 新增目录：`src/format-core/`（`index.ts`、`table.ts`、`__tests__/`）。
- 修改文件：`src/cli/formatter.ts`、`src/sdk/format/index.ts`、
  `src/perf/output/report.ts`、`src/perf/output/markdown/table.ts`、
  `src/cli/commands/perf/shared.ts`。
- 不改变任何对外导出符号（`summarizeContext`、`redactValue` 等保持可导入）。
