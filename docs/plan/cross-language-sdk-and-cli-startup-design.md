# 跨语言 SDK 与 CLI 启动优化设计方案

> 状态：P0/P1 已实施（见文末实施状态）；CLI 单文件打包经评审**明确不做**。
> 关联文档：[daemon IPC 协议规范](../daemon-ipc-protocol.md)、[Rust perf 原生增强设计（P2，暂不实施）](./long-term/rust-perf-native-enhancement-design.md)

## 1. 背景与目标

项目现状（main 分支实测）：TypeScript 实现，源码约 5.9 万行（不含测试），其中 `perf/` 约 2.6 万行（外部工具编排域）、`protocol/` 约 1.7 万行（JDWP/DLV/LLDB/DAP 等纯 socket 协议实现）。运行时依赖仅 commander/chalk/ws/zod/@iarna/toml 五个。

原议题"是否整体迁移 Rust + Python 绑定"的结论是**不迁移**：本项目是 IO 编排器而非计算器（perf 域瓶颈在外部工具进程，协议层是网络 IO），全量重写的收益无法覆盖 5.9 万行源码 + 3.5 万行测试的重写成本与回归风险。本方案只解决原议题中的三个真实痛点，并明确放弃其中一个。

| 痛点 | 决策 | 手段 |
| --- | --- | --- |
| 免 npm、直接二进制 | **放弃打包**（评审结论：npm 全局安装效果一致，SEA 约 90MB 无明显收益，bun 引入额外依赖与运行时分叉） | 不实施；分发形态维持 npm 包 + `npm i -g` |
| 初始化开销 | 实施 P1 | CLI 懒加载改造，冷启动 450ms → 约 170ms |
| 跨语言/全局使用（"动态库"诉求） | 实施 P0 | daemon IPC 协议固化为对外契约 + 官方 Python 薄客户端；daemon 即"服务化的动态库" |

核心思路：**不重写内核，把已有的 daemon IPC 通道升级为受支持的多语言集成面**。daemon 已实现会话托管、事件缓冲、await 语义与方法白名单，其 length-prefixed JSON 帧协议天然语言无关——任何语言写一个数百行的 socket 客户端即可获得与 TS SDK 同等的能力，这正是"全局动态库"的服务化等价物，且天然多进程、多语言并存。

## 2. P0：daemon IPC 作为跨语言 SDK

### 2.1 交付物

1. **协议规范文档**（[docs/daemon-ipc-protocol.md](../daemon-ipc-protocol.md)）：把 daemon 侧实现（`src/ipc/transport.ts`、`src/daemon/protocol.ts`、`src/daemon/server.ts`）中隐式的对外行为固化为规范——端点解析、token 握手、帧格式、封套、值序列化标签、命令参考、错误模型、客户端实现清单。协议版本固定为 `PROTOCOL_VERSION = 1`，不提供旧版本迁移。
2. **官方 Python 薄客户端**（`clients/python/`）：纯标准库实现（无第三方依赖），交付：
   - `transport`：帧编解码、socket 连接（POSIX Unix domain socket；Windows named pipe 暂不支持，显式抛错）、端点解析（`CLI_DEBUGGER_SOCK` / `XDG_RUNTIME_DIR` / `$TMPDIR/cli-debugger-<uid>/`）、token 文件读取；
   - `client`：`hello` 握手、线程安全的请求/响应匹配、按命令超时、`await`（客户端超时须大于服务端等待，复刻 `max(timeoutMs + 5000, 10000)` 规则）、`invoke` 白名单方法、事件/输出读取、上下文管理器与显式关闭；
   - `errors`：`DaemonError`（code + message）与 APIError 扩展字段（`errorType`/`errorCode`/`context`）的还原；
   - 值标签还原：`__date` → `datetime`、`__bigint` → `int`、`__undefined`/`__cycle` → `None`（Python 无对应语义，文档注明）。
3. **端到端验证**：Python 客户端对真实构建产物 daemon 完成握手、ping/status、sessions 列表、未知命令错误、await 空等超时的闭环验证。

### 2.2 明确不做

- Go/其他语言客户端：协议规范已就绪，后续按需增加（规范文档即第三方实现依据）。
- Windows named pipe 客户端：POSIX 优先，规范文档已描述 pipe 语义，Python 侧显式 `NotImplementedError`。
- Python 客户端不承诺脱离 npm 环境"完全替代"TS SDK：daemon 进程本身仍是 Node 运行时；Python 客户端解决的是"使用方无需安装本 npm 包"。

## 3. P1：CLI 冷启动懒加载

### 3.1 现状测量（Node 22，独立进程，多次取中位）

| 测量项 | 耗时 |
| --- | --- |
| Node 进程基线 | ~38ms |
| `dist/ipc/index.js`（最小集） | ~6ms |
| `dist/protocol/index.js`（全部协议实现注册） | ~130-160ms |
| `dist/perf/daemon.js`（perf 域） | ~130-145ms |
| **`dist/cli/index.js`（CLI 全量冷启动的模块加载段）** | **~405-450ms** |

构成分析：`cli/index.ts` 顶部 `import "../protocol/index.js"` 无条件加载全部协议实现；`commands/perf/*` 经 `shared.ts` 顶部静态 import 拖入整个 perf 域；其余命令组（session/execution/breakpoints/inspection/daemon）依赖均为中量级（daemon barrel ~87ms，含 SessionManager/zod schema，属命令共享最小集）。

### 3.2 改动 1：内置协议注册懒加载

- `src/protocol/client.ts`：registry 扩展惰性工厂表——新增 `registerProtocolLazy(name, loader)`，`loader: () => Promise<ProtocolFactory>`；`createClient`（async）在同步表未命中时解析 loader 并缓存实体工厂；`getRegisteredProtocols`/`hasProtocol` 立即包含惰性注册的名字（daemon `hello` 响应依赖完整名单）；`clearRegistry` 同时清理；`createClientWithoutConnect` 保持同步语义，命中惰性名字时抛出指引使用 `createClient` 的错误（该函数无生产调用点，仅导出兼容）。
- 新增 `src/protocol/lazy.ts`：导出 `registerBuiltinProtocolsLazily()`，按协议名注册六个名字（jdwp/dlv/lldb/debugpy/py-debug/js-debug）的动态 import 工厂。
- `src/cli/index.ts`：`import "../protocol/index.js"` 改为 `registerBuiltinProtocolsLazily()`。
- 库入口 `src/index.ts` 与子路径导出 `cli-debugger/protocol` 保持静态导出（`JDWPClient` 等类与静态注册行为不变），SDK 用户零感知；仅 CLI 进程切换到惰性注册。
- daemon standalone 入口保持静态注册（常驻进程对冷启动不敏感，最小化改动面）。

### 3.3 改动 2：perf 命令组动态加载

perf 子命令的重量 100% 来自 `shared.ts` 顶部静态 import（`perf/index.js`、catalog、diagnostics、store、schema 等）。改造：

- `commands/perf/index.ts`：顶部仅保留 type import 与四个子模块的**动态**引用；`perf` 容器与 helpText 同步注册；`preAction` 内动态 import `ensurePerfConfig`；子命令组注册改为元数据桩——桩 action 内 `await import("./discovery.js")` 等动态加载真实模块组并委派（保持每个子文件的原注册函数不变）。
- 子命令桩必须携带 commander 解析所需的完整元数据（名称/别名/参数/选项），否则 parse 阶段即报未知选项——因此桩拆分落在各子文件内部：各子文件顶层 import 改 type-only，action 回调开头 `const s = await import("./shared.js")` 后解构使用；`loadShared` 辅助函数收敛重复。TypeScript 编译期校验兜底（顶层运行时 import 移除后，漏改引用即编译报错）。

### 3.4 范围边界

- daemon barrel（~87ms）与 `sdk/config`（zod + TOML，~30ms）为全部命令共享的最小必要集，本次不动；进一步压缩（如 zod schema 惰性构建）收益有限、复杂度不成比例。
- 非守护直连模式下 `createClient` 动态 import 协议实现，增加首次连接约 10-30ms（等效于原静态加载，仅位置后移）；daemon 模式下 CLI 进程不加载协议实现，收益为净减。

### 3.5 预期与验证

预期冷启动（模块加载段）：450ms → 约 150-180ms（含 Node 基线共约 190-210ms），改善约 60%。验证：`npm run typecheck` / `npm run lint` / `npm test` 全量通过；独立进程复测 `dist/cli/index.js` 模块加载耗时；`dap --help`、非 daemon 直连（mock 协议路径由既有单测覆盖）、daemon 模式、`dap perf list` 各路径回归。

## 4. 后续演进（P2，单独文档，暂不实施）

Rust 的定位收窄为 **perf 域的原生局部增强**（栈 collapse/符号化/火焰图聚合等 CPU 密集环节），以 cdylib + napi-rs 形态渐进接入并被现有 TS 壳调用；协议层、CLI、daemon、perf 编排均不迁移。详见 [rust-perf-native-enhancement-design.md](./long-term/rust-perf-native-enhancement-design.md)，当前阶段不实施。

## 5. 实施状态

| 项 | 状态 |
| --- | --- |
| IPC 协议规范文档 | 已交付（docs/daemon-ipc-protocol.md） |
| Python 薄客户端 + 单元测试 | 已交付（clients/python/，39 个单元测试通过） |
| Python 客户端对真实 daemon 端到端验证 | 已通过（2 个 e2e：握手/ping/status/错误/shutdown 生命周期与 token 清理） |
| 协议注册懒加载 | 已实施（src/protocol/lazy.ts、registry 扩展 registerProtocolLazy） |
| perf 命令组动态加载 | 已实施（meta.ts 抽离注册期 helper；四个子文件 action 动态加载 shared） |
| 冷启动复测 | CLI 模块加载段 450ms → 约 145-170ms，改善约 65%；perf 注册组 7ms |
| e2e / daemon-e2e 回归 | 通过项与基线一致；5+3 个失败项已甄别为既有问题（测试引用不存在的 `src/perf/html.js`/`store/index.js`/`remote.js`/`daemon-runner.js`，及 lifecycle 断言 stdout 而错误按规范写 stderr），与本次改动无关 |
| Rust 局部增强（P2） | 仅设计，未实施 |

验证记录：`npm run typecheck` / `npm run lint`（0 告警）/ `npm test`（157 文件、1872 用例全通过）通过；CLI 冒烟覆盖 `--help`、`perf list`（perf 域动态加载）、daemon start/status/stop 闭环、非 daemon 直连下 lazy 协议实例化（返回 ConnectionError 而非 "not registered"，证明按需加载链路正确）。
