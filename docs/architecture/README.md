# 架构与开发说明

本目录存放面向本仓库开发者的说明：理解架构、增改协议与 CLI 命令、编写测试时查阅。面向部署环境的 Agent skill 只有 `skills/debug-service/`，不在此处。

## 索引

| 文件 | 内容 | 何时查阅 |
|------|------|----------|
| `architecture.md` | 项目目录结构、模块依赖方向、核心 `DebugProtocol` 接口 | 理解整体架构、新增协议 |
| `cli-commands.md` | Commander 装配、命令分组、auto-context 模式 | 新增或修改 CLI 命令 |
| `testing-guide.md` | Vitest 层级、Mock 模式、常见陷阱 | 编写或修复测试 |
| `protocols.md` | JDWP、Delve、LLDB 与 DAP 家族协议实现细节 | 协议开发 |
| `sdk.md` | `Debugger` 主类、子模块、配置系统 | SDK 编程面开发 |
| `daemon-session.md` | 会话托管、IPC 约束、目标拉起 | daemon 与会话开发 |
| `perf-domain.md` | 三层入口、目标解析、能力组织 | 性能域开发 |

## 说明

协议参考文档按协议分目录存放在 `docs/jdwp/`、`docs/dlv/`、`docs/lldb/`，性能域总览在 `docs/perf/README.md`，本目录的协议开发指南与性能域指南侧重本仓库实现细节。
