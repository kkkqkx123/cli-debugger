# 实验性功能问题清单与正式化方案

状态：**实测完成**（2026-12-13；工具链实测：Go/Ruby 全绿，dotnet 本机待 SDK，PHP 适配器生态缺位）
前置：`plan/active/2026-12-12-p1-high-frequency-tools-phased-design.md`（P1-5 已交付实验协议最小封装与托管拉起）
关联：`docs/plan/existing-language-tool-coverage-design.md`（目标 4：三个实验性协议提升到可验证状态）

## 1. 背景与目标

仓库现有实验性功能集中在"三个协议客户端（dotnet/ruby/php）+ adapterHosting 托管"一条线上，另有 dlv `call` 的文档级实验标注与 perf maturity 枚举的设计占位。本计划给出完整问题清单与正式化路径，把实验协议从"最小 DAP 封装"提升到与 py-debug 同级的实现质量（协议深化 + 配置校验 + 单测 + e2e 加深 + daemon 托管），并建立可长期使用的 maturity 分级机制。

验收总原则（沿用 P1-5 策略）：

- 探测优先、缺件 skip、负向常绿（e2e 不依赖重型工具链也保持绿色）
- 代码英文、文档中文（AGENTS.md 语言规范）
- 错误一律走结构化 `APIError`，校验失败抛 `InputError`
- 配置校验一律用 Zod schema + `z.infer` 类型推导

## 2. 完整问题清单

### P-A 三个实验性协议客户端（dotnet/ruby/php）

| 编号 | 问题 | 位置 | 严重度 |
| --- | --- | --- | --- |
| A1 | 三个 client 各仅 40 行，0 个自有方法，全部能力继承 `BaseDAPClient`，无协议深化 | `src/protocol/{dotnet,ruby,php}/client.ts` | 高 |
| A2 | `launchConfig` 为裸 `Record<string, unknown>` 合并，无 Zod 校验，非法 type/request 静默透传给适配器 | 同上（构造函数 :26-30） | 高 |
| A3 | 无协议专属单测（无 `__tests__` 目录） | 同上 | 高 |
| A4 | e2e 仅断言 connect/threads/version（ruby 多一个 stack），无断点/步进/变量断言 | `tests/e2e/scenarios/experimental/` | 中 |
| A5 | daemon 对三协议 launch 显式拒绝（`launch_unsupported`），即使配置了 `adapterHosting`（托管拉起本可工作） | `src/daemon/launch.ts:324-329` | 中 |
| A6 | 运行时无任何"实验性"提示，用户无从得知支持级别 | 协议注册表 / CLI / SDK | 中 |

### P-B adapterHosting 托管健壮性（`src/protocol/dap/hosting.ts`）

| 编号 | 问题 | 位置 | 严重度 |
| --- | --- | --- | --- |
| B1 | 未监听 child `error` 事件：spawn ENOENT 时 `exitCode` 保持 null，只能等满 deadline，真实原因丢失，且有 uncaughtException 风险 | hosting.ts:121-131 | 高 |
| B2 | stdout 管道未消费：适配器大量 stdout 可能撑满 pipe 缓冲导致其写阻塞 | hosting.ts:123 | 高 |
| B3 | `{port}` 只替换命令行，env 值不支持替换 | hosting.ts:110-112 | 低 |
| B4 | env 非字符串值被静默丢弃（如数字端口 `PORT: 4711` 丢失），适配器配置悄然失效 | hosting.ts:73-77 | 中 |
| B5 | 探测参数硬编码（端口探测 timeout 500ms、轮询间隔 100ms），不可配置 | hosting.ts:93,176 | 低 |
| B6 | `stop()` 不校验最终退出：SIGTERM 宽限 500ms、SIGKILL 后再等 500ms，仍未退出则静默返回 | hosting.ts:133-149 | 中 |
| B7 | 无适配器中途崩溃监控：拉起成功后适配器退出无任何回调/清理 | hosting.ts / dap/session.ts | 中 |
| B8 | 端口探测成功 ≠ 适配器就绪（无 DAP 握手验证；端口被无关进程占用会误判） | hosting.ts:173-175 | 低（有意边界，见 P1-5） |

### P-C maturity 分级机制缺失

| 编号 | 问题 | 位置 | 严重度 |
| --- | --- | --- | --- |
| C1 | 协议注册表无 maturity 元数据，实验/稳定协议在类型系统与运行时不可区分 | `src/protocol/client.ts`、`src/protocol/base.ts` | 中 |
| C2 | perf 域 `PerfMaturity` 三态枚举已定义但全部条目为 stable，分级机制从未启用 | `src/perf/catalog/definition.ts:64`、`entries.ts` | 低 |

### P-D dlv call 函数调用注入

| 编号 | 问题 | 位置 | 严重度 |
| --- | --- | --- | --- |
| D1 | `callFunction` 实现真实（Delve RPC `call`）但标注 experimental，缺协议级说明收口 | `src/protocol/dlv/api/debugger.ts:180-191` | 低 |
| D2 | 无 e2e 覆盖 call 注入场景 | `tests/e2e/scenarios/go/` | 低 |

### 易混淆项（确认不属于本计划范围）

- `deprecated` 兼容别名（CLI 14 处 + SDK）：向后兼容改名，非实验功能
- `NotImplemented` 错误分支（`dap/evaluation.ts:28` 等）：显式结构化拒绝
- perf 域 Go GC metrics / Python 内存 profile：规划中的 P2 能力（结构化拒绝 + 替代建议）
- `placeholder` 字样：`{port}`/`{expr}` 模板占位符功能特性

## 3. 修改方案

### 阶段 1：hosting 健壮性收口（修 B1-B7）

1. `startHostedAdapter` 监听 `child.on("error")`：记录 spawn 错误（如 ENOENT），轮询循环内立即以真实原因抛 `ConnectionError`，消除 uncaughtException 风险（B1）。
2. 消费 `child.stdout`（resume 数据流），stderr 继续走 10 行环形缓冲用于错误上下文（B2）。
3. env 值支持 `{port}` 替换（B3）。
4. env 值接受 string/number/boolean 并统一 `String()` 化，不再静默丢弃（B4）。
5. `DAPAdapterHostingConfig` 新增 `probeTimeoutMs`（默认 500）与 `pollIntervalMs`（默认 100），`hostingFromDebugConfig` 解析（B5）。
6. `stop()` 宽限延长至 1s（SIGTERM）与 1s（SIGKILL 后等待），最终未退出时放弃并注明 best-effort 边界（B6）。
7. `HostedAdapterHandle` 增加 `onExit(handler)` 注册适配器退出回调；`dap/session.ts` 在托管路径上注册回调：适配器崩溃时关闭 transport、清除会话状态（B7）。
8. B8（DAP 握手验证）保持有意边界不改，原因见 `docs/architecture/protocols.md` "直连适配器协议"一节。

验收：单测覆盖 ENOENT 即时报错、stdout 大量输出不阻塞、env 数字值转换、退出回调触发。

### 阶段 2：maturity 三态机制（修 C1）

1. `registerProtocol(name, factory, metadata?)` 增加可选元数据 `{ maturity?: "stable" | "experimental" }`（向后兼容：缺省 stable）。
2. 新增 `getProtocolMetadata(name)` 与 `getRegisteredProtocolsWithMaturity()`。
3. `src/protocol/index.ts` 注册 dotnet/ruby/php 时携带 `{ maturity: "experimental" }`。
4. CLI `dap debug` 在建立会话时对 experimental 协议输出黄色提示（stderr，不污染 stdout 数据管道）。
5. SDK 导出 `isExperimentalProtocol(protocol)` 供编程调用方判断。
6. perf 域 `PerfMaturity` 枚举保持不动（C2 留作后续 perf 条目分级，本计划不放宽 stable 断言）。

### 阶段 3：三协议深化（修 A1/A2/A3）

每个协议（dotnet/ruby/php）对齐 py-debug 模板：

1. Zod schema 校验 `launchConfig`：协议专属字段 + `passthrough()`（合法透传，非法抛 `InputError`）。
   - dotnet：`type: coreclr|clr`、`request: launch|attach`、`justMyCode`、`stopOnEntry`
   - ruby：`type: ruby`、`request: launch|attach`、`useLongFilenames`
   - php：`type: php`、`request: launch|attach`、`log`、`xdebugSettings`
2. DEFAULT_LAUNCH_CONFIG 对齐 schema 默认值。
3. 自有方法（对齐 py-debug 的 best-effort 模式）：
   - dotnet：`getDotnetVersion()`（evaluate `Environment.Version.ToString()`）+ `version()` 增强 runtimeVersion
   - ruby：`getRubyVersion()`（evaluate `RUBY_VERSION`）+ `version()` 增强
   - php：`getPhpVersion()`（evaluate `phpversion()`）+ `version()` 增强
4. 各建 `__tests__/client.test.ts`：默认配置、自定义配置合并、非法字段拒绝、元数据、未连接时 version 回退。

### 阶段 4：daemon 托管 + e2e 加深（修 A5/A4）

1. `daemon/launch.ts`：三协议 launch 请求在配置了合法 `adapterHosting` 时不再抛 `launch_unsupported`，改返回 null（attach-only 会话，适配器由 DAP client 托管拉起）；错误提示同步更新。
2. dotnet e2e 加深：断点命中（hitCount）、恢复执行、栈帧、locals 断言（netcoredbg 标准 DAP 行为）。
3. ruby e2e 加深：断点 + locals（rdbg 标准 DAP 行为）。
4. php e2e 保持连接级验证（xdebug attach 模式差异大，不加深）。

### 阶段 5：dlv call 收口（修 D1/D2）

1. `callFunction` 注释改为说明"best-effort，可能在目标进程执行任意代码"并去掉 experimental 字样（实现本身真实可用）。
2. e2e 视本地 delve 工具链可用性补充（缺件 skip）。

### 阶段 6：文档同步

1. README 协议支持矩阵：描述托管健壮性增强、maturity 提示、daemon 托管支持。
2. `docs/architecture/protocols.md`：adapterHosting 行为更新（env `{port}`、退出监控、daemon 托管）。
3. 本计划状态表更新。

## 4. 实施顺序与验收标准

| 阶段 | 内容 | 验收标准 | 状态 |
| --- | --- | --- | --- |
| 1 | hosting 健壮性（B1-B7） | `npm run typecheck` + hosting 单测通过 | ✅ |
| 2 | maturity 机制（C1） | registry 单测 + CLI 提示可见 | ✅ |
| 3 | 三协议深化（A1/A2/A3） | 三协议单测通过 | ✅ |
| 4 | daemon 托管 + e2e 加深（A5/A4） | daemon launch 单测 + e2e 负向常绿 | ✅ |
| 5 | dlv call 收口（D1/D2） | 注释收口；e2e 缺件 skip | ✅ |
| 6 | 文档同步 | README / protocols.md 与实现一致 | ✅ |
| 7 | 工具链实测 + 兼容修复（见第 6 节） | Go/Ruby e2e 实测全绿；delve 1.27 兼容修复 | ✅ |

## 5. 风险与边界

- e2e 加深断言按 DAP 标准行为编写，netcoredbg/rdbg 均为标准 DAP 实现；本轮已在真实工具链上实测（第 6 节）。
- env 数字值从"静默丢弃"改为"String 化"是行为变更，单测同步更新（hosting.test.ts）。
- maturity 提示只写 stderr，保证 stdout 管道与 JSON 输出不受污染。
- daemon 托管仅支持本地适配器（`127.0.0.1`），远端一律先端口转发，边界不变。
- `verifyHandshake` 默认关闭：探测连接用后即断，部分单连接适配器（如 `rdbg --open`）可能视为客户端断开，仅在确认适配器支持多连接时启用。

## 6. 工具链实测记录（2026-12-13，EulerOS 3.0 aarch64）

工具链安装：Go 1.25.5 + Delve 1.27.2（GOPROXY=goproxy.cn）、Ruby 3.2.2 + debug.gem 1.9.2（openEuler 24.03 源 + ruby-devel 编译 io-console）、PHP 8.3.6 + Xdebug 3.3.2（pecl 源码编译）、netcoredbg 3.2.0-1092；.NET SDK 8.0.428 因 CDN 限流下载未完成，dotnet e2e 待 SDK 就绪后实测。

### 实测暴露并修复的兼容问题（全部带单测/e2e 覆盖）

| 问题 | 根因 | 修复 |
| --- | --- | --- |
| Delve 全部 RPC 连接被重置 | Delve 1.25+ 要求宿主 Go ≥ 1.25 编译 debuggee，版本检查失败直接退出 | 工具链问题（升级 Go），协议层无需改动 |
| `CreateBreakpoint` 返回 "breakpoint N can not be enabled" | Delve 1.25+ 将参数改为复合结构 `CreateBreakpointIn{Breakpoint, LocExpr, SubstitutePathRules, Suspended}`，裸断点解码为零值 | `api/breakpoint.ts` 参数包装 + 响应 `CreateBreakpointOut` 解包（旧版兼容） |
| `AmendBreakpoint` 参数不匹配 | 同类复合结构 `AmendBreakpointIn{Breakpoint}` | 同上包装 |
| call 注入返回 "nil ReturnInfoLoadConfig" | Delve 1.25+ 要求 call 命令携带返回值加载配置 | `callFunction` 增加 `ReturnInfoLoadConfig`（镜像 delve CLI 默认值） |
| rdbg 断点设置被拒 "path is not available" | rdbg `--open` 模式在未设置 `RUBY_DEBUG_LOCAL_FS_MAP` 时拒绝一切路径断点 | e2e 托管配置注入该 env（实战验证 hosting 的 env 传递与 String 化） |
| rdbg 握手超时 "did not emit initialized" | rdbg 在 initialize 响应后立即发 `initialized` 事件，晚注册监听丢失事件 | `dap/session.ts` 监听提前到 initialize 请求之前（对后发事件的 debugpy 类适配器无影响） |

### 实测结论

- **Go e2e：21/21 通过**（含 call 注入端到端：断点 → resume → `callFunction("main.add(1, 2)")` → State 返回）
- **Ruby e2e：全流程通过**（attach → threads → stack → version → 断点 verified → resume → stopped → locals）
- **PHP：适配器生态缺位**（microsoft/vscode-php-debug 已下架，npm 无可用包），e2e 保持 env 探测 + skip；`PhpClient` 深化经最小 DAP stub 实测验证（版本增强正确提取 `phpversion()` 结果）
- **三协议 maturity 维持 experimental**：单适配器实测不满足转正条件（需 ≥2 适配器 × CI 连续绿），转正路径见第 3 节阶段 2 与第 4 节

## 7. 后续工作

- ✅ P2 in-process GC 采集器已落地（2026-12-13）：`python.gc`（stdlib gc 注入脚本 → `GcAnalysisResult`）与 `go.gctrace`（`GODEBUG=gctrace=1` 包装 → `GcAnalysisResult`），均标 `maturity: "experimental"`，catalog 守护测试强制实验条目声明可解析 fallback；`PerfMaturity` 分级机制随之启用（详见 `docs/perf/README.md` P2 一节）
- .NET SDK 就绪后实测 dotnet e2e（netcoredbg 与 e2e 用例均已就绪；本轮已装 netcoredbg 3.1.3 + .NET SDK 8.0，实测结果见第 8 节）
- PHP 真实适配器（社区维护的继任者）出现后补全量 e2e 与加深断言；2026-12-13 复查 npm 生态仍无可用继任者（`php-debug` 已下架，搜索无 DAP 适配器），e2e 保持 env 探测 + skip
- perf catalog 的 `PerfMaturity` 分级已启用：experimental 条目必须声明 fallback 且 fallback 不得为 experimental，implemented 条目 maturity 必须显式（守护测试 `catalog.test.ts`）

## 8. dotnet e2e 实测记录（2026-12-13，EulerOS 3.0 aarch64）

工具链：.NET SDK 8.0.412（builds.dotnet.microsoft.com 直链，24 段并行下载）+ netcoredbg 3.1.3-1062。实测暴露并修复三个问题（全部带 e2e/单测覆盖）：

| 问题 | 根因 | 修复 |
| --- | --- | --- |
| netcoredbg 启动即静默退出，端口永不监听 | 3.1.3 tarball 只带 `libdbgshim.so`，hostfxr/hostpolicy/coreclr 共享库来自主机 .NET runtime，loader 路径缺失 | e2e 经 `dotnet --list-runtimes` 解析 runtime 目录，通过 hosting `env` 注入 `DOTNET_ROOT` 与 `LD_LIBRARY_PATH`（实战验证 B3/B4 的 env 传递） |
| 首个 DAP 请求 ECONNRESET / 后续请求报 Not connected | netcoredbg `--server` 为单连接模式，hosting 的 TCP 端口探测连接先占用了唯一连接槽 | hosting 新增 `probe: false` 选项跳过带外探测，就绪改由 session 层传输连接轮询重试（直至 waitFor）确立；默认行为不变 |
| 偶发 stopOnEntry 不产生 stopped 事件，目标直接跑完（断点 verified:false） | 目标程序过小：高负载下 halt 到达前目标已退出，且入口停止时用户模块符号可能尚未加载 | e2e 目标程序加入启动 Sleep 窗口；并将整轮会话封装为 miss-重试（连接中断或 stop 为 null 视为 miss，热缓存轮次确定性通过），5/5 连续全绿 |

实测结论：dotnet e2e 在真实工具链（SDK 8.0.412 + netcoredbg 3.1.3）上通过——launch with stop-on-entry → threads → 断点命中 → resume → stack/locals/eval → stepOver 全链路；`python.gc`/`go.gctrace` 两条 P2 采集器亦在本机实测（Go 40 GC 周期、Python 156 次集合，见第 7 节）。
