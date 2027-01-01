# 文档索引

本目录存放设计文档、协议参考、使用指南与计划记录。代码与 `AGENTS.md` 是项目结构的事实来源，文档用于解释设计与操作约定，不替代代码。

## 目录结构

| 目录 | 内容 | 生命周期 |
| --- | --- | --- |
| `guides/` | 面向用户与运维的稳定文档：部署、错误处理、daemon IPC 契约 | 现行 |
| `architecture/` | 面向本仓库开发者的说明：架构、CLI 命令、协议实现细节、测试指南与常见陷阱 | 现行 |
| `jdwp/` | JDWP 协议参考与最佳实践 | 现行 |
| `dlv/` | DLV 协议参考 | 现行 |
| `lldb/` | LLDB 协议参考与 Python API | 现行 |
| `perf/` | 性能分析域总览、已落地设计与待实施路线 | 现行 + 路线 |
| `plan/active/` | 进行中的设计方案与任务清单 | 活跃 |
| `plan/backlog/` | 已确认但尚未实施的方案 | 待实施 |
| `plan/archive/` | 已完成或已实施的一次性整改记录 | 归档 |
| `tests/` | 跨语言测试前置条件说明 | 现行 |
| `benchmarks/` | 性能基线索引与运行方法 | 现行索引 |
| `archive/` | 历史快照：旧版 Go 设计、旧分析、旧计划、旧基准 | 归档 |

## 文档状态约定

- 文件名使用小写 kebab-case，禁止中文文件名；日期前缀只用于不可变的历史快照。
- 活跃计划与待实施方案必须放在 `plan/active/` 或 `plan/backlog/`，完成后移入 `plan/archive/`。
- 已落地的实现细节以代码、`README.md` 与 `AGENTS.md` 为准，历史计划只保留决策背景。
- 文档用中文叙述，代码标识符、文件路径与命令用英文。
- 新增相对链接必须在合并前验证可解析。

## 现行入口

| 主题 | 文档 |
| --- | --- |
| 部署与运维 | [guides/deployment.md](./guides/deployment.md) |
| 错误处理 | [guides/errors.md](./guides/errors.md) |
| Daemon IPC 契约 | [guides/daemon-ipc-protocol.md](./guides/daemon-ipc-protocol.md) |
| 命令速查 | [jdwp/commands-quick-reference.md](./jdwp/commands-quick-reference.md) |
| JDWP 协议 | [jdwp/README.md](./jdwp/README.md) |
| DLV 协议 | [dlv/README.md](./dlv/README.md) |
| LLDB 协议 | [lldb/usage.md](./lldb/usage.md) |
| 性能分析域 | [perf/README.md](./perf/README.md) |
| 测试前置条件 | [tests/language-prerequisites.md](./tests/language-prerequisites.md) |

## 计划索引

| 状态 | 文档 |
| --- | --- |
| 进行中 | [plan/active/2026-12-31-remaining-tasks-design.md](./plan/active/2026-12-31-remaining-tasks-design.md) |
| 进行中 | [plan/active/2026-12-09-sdk-perf-remaining-tasks-design.md](./plan/active/2026-12-09-sdk-perf-remaining-tasks-design.md) |
| 进行中 | [plan/active/2026-12-12-high-frequency-tools-design.md](./plan/active/2026-12-12-high-frequency-tools-design.md) |
| 待实施 | [plan/backlog/remote-debugging.md](./plan/backlog/remote-debugging.md) |
| 待实施 | [plan/backlog/wf-integration.md](./plan/backlog/wf-integration.md) |
| 待实施 | [plan/existing-language-tool-coverage-design.md](./plan/existing-language-tool-coverage-design.md) |
| 已实施路线 | [perf/roadmap.md](./perf/roadmap.md) |
| 历史归档 | [archive/README.md](./archive/README.md) |