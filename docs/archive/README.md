# 归档文档

本目录保存历史快照与已完成的一次性文档，用于追溯决策背景。归档内容不再维护，不代表当前行为；现行规范以代码、`README.md`、`AGENTS.md` 与 `docs/` 下其余目录为准。

## 子目录

| 目录 | 内容 | 说明 |
| --- | --- | --- |
| `legacy-go-spec/` | 早期 Go 版本需求、设计与任务 | 项目已迁移到 TypeScript，整体过时 |
| `old-designs/` | `ts-implementation.md`、LLDB 桥接与实现稿 | 自述已过时或已并入现行设计 |
| `old-analyses/` | 旧功能差距分析与扩展功能指南 | 2026-07 快照 |
| `old-tests/` | JDWP 测试用例设计、覆盖进度、输出格式 E2E 计划 | 结果已进代码与测试 |
| `old-jdwp-notes/` | 根目录迁移来的中文 JDWP 笔记 | 与 `docs/jdwp/` 重复，保留备查 |
| `old-plans/` | 已完成或已合并的计划原文 | 按主题分子目录 |
| `old-benchmarks/` | 2026-12-07 性能基线快照 | 现行索引见 `docs/benchmarks/README.md` |
| `process-launch-modes.md` | 进程启动形态与停止语义矩阵 | 历史参考 |
| `remote-support-matrix.md` | 远程功能支持矩阵 | 历史参考 |

## old-plans 子目录

| 子目录 | 内容 | 去向 |
| --- | --- | --- |
| `perf/` | 能力盘点、命令收敛、P1/P2/P3 细化设计 | 已合并为 `docs/perf/` |
| `remote/` | 远程调试第一批、后续与纳入范围设计 | 已合并为 `docs/plan/backlog/remote-debugging.md` |
| `wf/` | wf-integration 设计、任务清单与已实施整改 | 设计并入 `docs/plan/backlog/wf-integration.md`，整改记录归档 |
| `output-format/` | 输出格式化整改与补齐方案 | 已实施，原文归档 |
| `sdk-perf/` | SDK 性能集成第一、二阶段前置文档与测试说明 | 第二阶段计划在 `docs/plan/active/` |

## 使用约定

- 需要理解现行行为时，不要引用归档文档。
- 需要复用历史决策时，先核对代码与现行文档，确认结论仍成立。
- 归档文档内部的旧路径引用视为历史快照，不做持续维护。