# cli-debugger Skills

只收录随包发布、面向部署环境的 skill。开发说明见 `docs/architecture/`。

## 路由表

| Skill | 何时加载 |
|---|---|
| `debug-service/` | 在运行中目标上做在线调试：断点、单步、变量检查、性能采样，会话编排与失败分类 |
| `dap-setup/` | 安装部署、配置解析、daemon 运维、版本探针、退出码与排障 |
| `dap-cli/` | 需要具体 `dap` 命令语法：会话、执行、断点、检查、等待、输出、`perf` 采样（会话类命令需 daemon 模式） |
| `cli-debugger-sdk/` | 在代码里集成调试能力，而非调用命令行 |

## 边界

装 daemon 归 `dap-setup`，用 daemon 会话归 `dap-cli`；调试方法论归 `debug-service`，命令 flag 查 `dap-cli`；编程调用一律归 `cli-debugger-sdk`，命令行文档不写代码示例。