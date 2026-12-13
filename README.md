# CLI Debugger

多语言调试 CLI 客户端,采用插件化架构,使用 TypeScript 实现。

> 环境要求：Node.js 22+（npm `engines` 默认仅警告不拦截，部署前请确认运行时版本）。

## 项目状态

✅ 核心协议层（JDWP/DLV/LLDB/py-debug/js-debug）与会话管理
✅ Daemon 持久会话（IPC + 事件缓冲 + await 语义）
✅ 性能分析能力域（`dap perf` + `cli-debugger/perf`，见 [docs/perf/README.md](docs/perf/README.md)）
✅ SDK 无头调试闭环 P0（launch/attach、waitForStop、输出采集、递归变量、断点 hitCount）
✅ SDK 无头调试闭环 P1/P2（daemon 统一等待、会话管理、强类型事件、协议元数据、日志点、数据断点、断点续传、多目标编排）

### 协议支持级别

| 协议 | 语言 | 支持级别 |
| --- | --- | --- |
| `jdwp` | Java | ✅ 完整支持（有协议级 e2e 场景） |
| `dlv` | Go | ✅ 完整支持 |
| `lldb` | C/C++ | ✅ 完整支持 |
| `debugpy` / `py-debug` | Python | ✅ 完整支持 |
| `js-debug` | JavaScript / CDP | ✅ 完整支持 |
| `dotnet` | C# / .NET | ⚠️ 实验性（DAP 封装 + `launchConfig` Zod 校验 + 运行时版本探测；支持 `adapterHosting` 托管与 daemon 托管会话，e2e 已在真实工具链实测：断点/恢复/栈帧/locals，缺件 skip） |
| `ruby` | Ruby | ⚠️ 实验性（同上） |
| `php` | PHP | ⚠️ 实验性（同上） |

> 实验性协议支持适配器托管：在 `DebugConfig` 上传 `adapterHosting`（`command`/`env`/`port`/`waitFor`/`probeTimeoutMs`/`pollIntervalMs`/`verifyHandshake`/`probe`，命令行与 env 值均支持 `{port}` 占位符，非字符串 env 值会转换为字符串），客户端会在连接前拉起适配器进程、等待端口就绪（spawn 失败如 ENOENT 会立即以真实原因报错）、监控适配器中途退出并在会话关闭时回收。`probe: false` 供单连接适配器（如 netcoredbg `--server`）关闭带外 TCP 探测——探测连接本身会占用其唯一连接槽，此时就绪改由客户端传输连接轮询重试（直至 waitFor）确立。`verifyHandshake: true` 会在端口就绪后追加一次最小 DAP initialize 探测以排除无关进程占用端口（默认关闭：探测连接用后即断，部分单连接适配器如 `rdbg --open` 可能视为客户端断开）。daemon 对这三个协议接受带合法 `adapterHosting` 的托管会话（不再一律拒绝 launch）。协议级 e2e 见 `tests/e2e/scenarios/experimental/`（dotnet/ruby/php）与 `tests/e2e/scenarios/native/lldb-languages.test.ts`（swift/rust/objc），全部探测优先、缺件 skip。
>
> 实验性协议在注册表携带 `maturity: "experimental"` 元数据：`dap debug dotnet|ruby|php` 建立会话时会输出实验性提示（stderr），SDK 可用 `isExperimentalProtocol(protocol)` 编程判断（见 `src/protocol/client.ts`）。正式化路线与工具链实测记录见 `docs/plan/active/2026-12-13-experimental-protocols-formalization-plan.md`（Go/Ruby/dotnet e2e 已在真实工具链实测全绿）。注意：`rdbg --open` 模式下路径断点需要环境变量 `RUBY_DEBUG_LOCAL_FS_MAP`（本地同机可设为 `/:/`），否则 rdbg 拒绝一切路径断点；netcoredbg 3.1.x 需要通过 hosting `env` 注入 `DOTNET_ROOT`/`LD_LIBRARY_PATH` 指向本机 .NET runtime。

## 项目结构

```
cli-debugger/
├── src/
│   ├── index.ts                   # 库入口（types + session + SDK，并注册内置协议）
│   ├── types/                     # 跨层数据契约
│   ├── protocol/                  # 协议层（dap/dlv/jdwp/lldb/py-debug/js-debug）
│   ├── cdp/                       # 共享 CDP 传输
│   ├── session/                   # 会话管理（SessionManager）
│   ├── daemon/                    # Daemon 持久会话（服务端/客户端/事件缓冲/目标启动）
│   ├── ipc/                       # IPC 传输（length-prefixed JSON 帧）
│   ├── sdk/                       # SDK facade（Debugger/查询/断言/格式化/配置）
│   │   └── config/                # 配置加载与校验
│   ├── cli/
│   │   ├── index.ts               # 命令程序装配与 daemon preAction
│   │   ├── context.ts             # CliContext（命令共享状态与会话辅助）
│   │   └── commands/              # 按命令域拆分的命令实现
│   ├── platform/                  # 平台进程发现（供 perf target 解析）
│   ├── perf/                      # 性能分析能力域
│   │   ├── analysis/              # 通用分析器与符号化
│   │   ├── profilers/             # 按语言划分的 profiler
│   │   ├── parsers/ tools/ runners/ compose/ diagnostics/
│   │   └── types/ catalog/ gate/ target/ output/ jmx/ runtime/
│   └── ...
├── docs/                          # 指南、协议参考、设计、计划与归档
├── skills/                        # 随包发布的用户向调试 skill（debug-service），开发说明见 docs/architecture
├── tests/                         # e2e 与 daemon-e2e 测试
├── package.json
├── tsconfig.json
└── vitest.config.ts
```

## 核心接口

### DebugProtocol

所有协议插件必须实现的核心接口:

```typescript
interface DebugProtocol {
  // 生命周期
  connect(): Promise<void>;
  close(): Promise<void>;
  isConnected(): boolean;

  // 元数据
  version(): Promise<VersionInfo>;
  capabilities(): Promise<Capabilities>;
  protocolName(): string;
  supportedLanguages(): string[];

  // 线程管理
  threads(): Promise<ThreadInfo[]>;
  stack(threadId: string): Promise<StackFrame[]>;
  threadState(threadId: string): Promise<string>;

  // 执行控制
  suspend(threadId?: string): Promise<void>;
  resume(threadId?: string): Promise<void>;
  stepInto(threadId: string): Promise<void>;
  stepOver(threadId: string): Promise<void>;
  stepOut(threadId: string): Promise<void>;

  // 断点管理
  setBreakpoint(location: string, condition?: string): Promise<string>;
  removeBreakpoint(id: string): Promise<void>;
  clearBreakpoints(): Promise<void>;
  breakpoints(): Promise<BreakpointInfo[]>;

  // 变量检查
  locals(threadId: string, frameIndex: number): Promise<Variable[]>;
  fields(objectId: string): Promise<Variable[]>;

  // 事件处理
  waitForEvent(timeout?: number): Promise<DebugEvent | null>;
}
```

## 配置系统

配置来自 TOML 文件与环境变量，经 Zod 校验后合并，优先级从低到高：

1. 默认值（Zod schema）
2. 全局配置（`~/.config/debugger/config.toml`，`[defaults]` 表）
3. 项目配置（`.debugger.toml`）
4. 环境变量（`DEBUGGER_*`，完整清单见 [docs/guides/deployment.md](docs/guides/deployment.md)）
5. 命令行选项 / 显式参数

**范围说明**：`Debugger.connect()` / `Debugger.connectViaDaemon()` **无参调用时会自动**走上述合并链（defaults → config.toml → .debugger.toml → `DEBUGGER_*`）；**显式传入 config 时行为完全不变**——不做显式参数与文件/环境的隐式部分合并，需要混合语义时用 `resolveDebugConfig(overrides)` 显式表达：

```typescript
import { Debugger, resolveDebugConfig } from "cli-debugger";

// 无参：从文件 + DEBUGGER_* 环境变量解析连接配置
const dbg = await Debugger.connect();

// 混合语义：文件/环境打底，显式覆盖优先
const dbg2 = await Debugger.connect(await resolveDebugConfig({ port: 5006 }));
```

`Debugger.launch()` / `Debugger.attach()` 不支持无参（`program` 为必需字段）。

## CLI 与 SDK 的关系

`dap` CLI 与 `Debugger` SDK 是两条并列的公共消费面，共享底层 `SessionManager` 与 daemon 通道，但互不依赖对方的上层封装：

- CLI 命令直接操作 `SessionManager` 中的协议客户端（daemon 模式下为 `DaemonProtocolClient`），或直接发送 `DaemonClient` IPC 请求（如 `continue --to` 的 await 语义）；
- SDK 面向编程用户，提供链式、事件驱动的 `Debugger` 门面（无头调试闭环、多目标编排）；
- 两者在 daemon 模式下使用相同的 clientFactory 注入手法（`remoteClientFactory`）；CLI 仅复用 SDK 的 `query.readSourceContext` 与 `config.detectProtocol` 两个工具。

## 使用示例

### 注册协议

```typescript
import { registerProtocol, createClient } from "cli-debugger/protocol";

// 注册自定义协议
registerProtocol("my-protocol", (config) => new MyProtocolClient(config));

// 创建客户端
const client = await createClient({
  protocol: "my-protocol",
  host: "localhost",
  port: 5005,
});
```

### 使用客户端

```typescript
// 获取所有线程
const threads = await client.threads();

// 暂停线程
await client.suspend(threads[0].id);

// 获取调用栈
const stack = await client.stack(threads[0].id);

// 获取局部变量
const locals = await client.locals(threads[0].id, 0);

// 恢复线程
await client.resume(threads[0].id);

// 关闭连接
await client.close();
```

## Daemon 持久会话

默认模式为无状态直连：每条 `dap` 命令独立运行并在退出时关闭自己创建的会话。启用 daemon 后，调试会话与事件缓冲托管在常驻进程中，跨命令持久存在。

### CLI 用法

```bash
# 启动/查看/停止 daemon（默认 socket: $XDG_RUNTIME_DIR/cli-debugger-daemon.sock，
# 无 XDG_RUNTIME_DIR 时使用 $TMPDIR/cli-debugger-<uid>/cli-debugger-daemon.sock）
dap daemon start
dap daemon start --socket /tmp/my-debug.sock
dap daemon start --idle-timeout 600000   # 空闲（无请求且无活跃会话）10 分钟后自动退出
dap daemon start --no-auth               # 关闭 token 认证（仅测试用）
dap daemon status                        # 含每会话能力表（output/launch/hitCount/eventMode）
dap daemon stop

# --daemon 开启持久会话模式（会话在 daemon 进程中存活）
dap --daemon debug --program ./app &
dap --daemon break add main.go:10
dap --daemon continue
dap --daemon await -t 30000        # 默认只等待调用之后的新 stop 事件
dap --daemon await --all           # 可选：消费历史 stop 事件
dap --daemon context
dap --daemon output --follow

# 自定义 socket
dap --socket /tmp/my-debug.sock debug --program ./app &
dap --socket /tmp/my-debug.sock sessions

# 多会话：--session 指定要附着的会话，thread/frame 切换持久在 daemon 侧
dap --daemon sessions
dap --daemon --session session_xxx threads
dap --daemon thread <thread-id>
dap --daemon frame up              # 支持索引 / up / down

# 断点增强
dap --daemon break add main.go:10 --condition 'i > 5'
dap --daemon break disable bp_1
dap --daemon break enable bp_1

# 会话与 daemon 生命周期
dap --daemon stop [session-id]
dap daemon stop                    # 停止 daemon（关闭全部会话）
```

### SDK 用法

无头调试闭环（AI Agent / CI）：

```typescript
import { Debugger } from "cli-debugger";

const dbg = await Debugger.launch({
  program: "app.py",
  args: ["--input", "data.json"],
});

await dbg.breakpoint("app.py:42", { condition: "i > 5", hitCount: 1 });
const stop = await dbg.waitForStop({ timeout: 30_000 });
if (stop) {
  const detail = await dbg.inspect("payload", { depth: 2 });
  console.log(stop.type, stop.location, detail?.children?.length ?? 0);
}

for (const line of dbg.output()) {
  console.log(`${line.stream}: ${line.text}`);
}

await dbg.terminate();
```

会话托管与 daemon 模式：

```typescript
import { Debugger } from "cli-debugger";

// 会话托管在 daemon 进程，事件与活动上下文跨连接持久
const dbg = await Debugger.connectViaDaemon({ protocol: "jdwp", port: 5005 });
dbg.on("breakpoint", (e) => console.log(e.location));
await dbg.disconnect();

// 或在已有实例上启用
const dbg2 = new Debugger({ protocol: "dlv", port: 2345 });
await dbg2.useDaemon();
await dbg2.connect();

// 附着到 daemon 中已有会话
const dbg3 = new Debugger({ protocol: "jdwp", port: 5005 });
await dbg3.attachDaemonSession("session_xxx");
await dbg3.disconnect({ keepSession: true }); // 仅断开客户端，保留 daemon 会话
```

daemon 托管启动、会话管理与协议元数据（P1）：

```typescript
import { Debugger } from "cli-debugger";

// 目标由 daemon 进程托管，SDK 仅持有远程会话
const dbg = await Debugger.launch({ program: "app.jar", daemon: true });
console.log(await dbg.version(), await dbg.protocolCapabilities());
console.log(await dbg.sessions());           // 列出 daemon 会话
await dbg.switchSession("session_xxx");       // 切换活动会话
await dbg.stop("session_xxx");                // 关闭指定会话
await dbg.restart();                          // 按原参数重启当前会话
await dbg.terminate();
```

日志点、数据断点、断点续传与多目标编排（P2）：

```typescript
import { Debugger, DebuggerGroup } from "cli-debugger";

const dbg = await Debugger.launch({ program: "app.py" });

// 日志点：命中时渲染消息并自动继续，不真正停下
const lp = await dbg.addLogpoint({ location: "app.py:42", message: "i={i}" });

// 数据断点与命中统计
await dbg.dataBreakpoint("this.count", "write");
console.log(await dbg.breakpointHitCounts());

// 断点续传
const saved = await dbg.exportBreakpoints();
await dbg.importBreakpoints(saved);

await lp.cancel();
await dbg.terminate();

// 多目标编排（串行 / 并行）
const group = new DebuggerGroup().add("a", dbg1).add("b", dbg2);
await group.parallel(async (d) => d.setSourceContextLines(3));
await group.stopAll();
```

### 性能分析用法

```bash
# 目标解析：--pid / --port / --name / --endpoint / --jmx / --session
# 通用能力（按 runtime 自动分发工具链，统一经 run 调用）
dap perf probe --jvm
dap perf run checkup --pid 3421
dap perf run cpu.profile --pid 3421 --duration 8s --symbolize
dap perf run cpu.stat --pid 3421 --duration 5s
dap perf run cpu.offcpu --pid 3421 --duration 5s
dap perf run trace.run --pid 3421 --duration 5s
dap perf run mem.profile --pid 3421
dap perf run gc.sample --pid 3421 --interval 1000 --duration 15s
dap perf run mem.diff --pid 3421 --interval 10000
dap perf compare a.json b.json
dap perf run thread.hang --pid 3421 --samples 3
dap perf run thread.lock --pid 3421 --tool auto
dap perf run io.profile --pid 3421
dap perf run system.snapshot --pid 3421
dap perf run baseline --pid 3421 --capture full
# JVM 专属
dap perf run mem.heap --pid 3421
dap perf run mem.histo --pid 3421 --top 30
dap perf run mem.dump --pid 3421 --file heap.hprof --allow-destructive --yes
dap perf run thread.dump --pid 3421
dap perf run gc.jfr --pid 3421 --duration 15s
dap perf run cpu.async --pid 3421 --event wall --duration 5s
dap perf run vm.jinfo --pid 3421
dap perf run vm.nmt --pid 3421
dap perf run vm.jattach --pid 3421 --cmd threaddump
# 远端 JVM（仅开 JMX 端口，无 Attach / daemon / jstatd）：JFR 事件直读流
dap perf run gc.jfr --jmx service:jmx:rmi:///jndi/rmi://host:9999/jmxrmi --duration 15s
# 远端 JVM（仅开 jstatd）：GC 计数器采样（JMX 不提供计数器语义，属有意为之）
dap perf run gc.sample --jmx jstatd://host:1099/42 --interval 1000 --duration 10s
# Go / Python / Node / 原生专属
dap perf run go.cpu --pid 7777 --duration 5s
dap perf run go.goroutine --pid 7777
dap perf run go.trace --pid 7777 --duration 5s
dap perf run go.bench --command ./... --profiles cpu,mem
dap perf run python.dump --pid 8888
dap perf run python.record --pid 8888 --duration 8s
dap perf run python.line --command python app.py
# 性能工具专属
dap perf run cpu.c2c --pid 1234
dap perf run native.gdbstack --pid 1234
dap perf run node.cpu --pid 9999 --duration 8s
dap perf run node.heap --pid 9999
dap perf run node.gc --log ./trace-gc.log
dap perf run node.report --pid 9999
dap perf run node.loop --pid 9999 --duration 5s
dap perf run syscall.summary --pid 1234 --duration 5s
dap perf run native.cachegrind --command ./app
dap perf run native.helgrind --command ./app
dap perf run native.symbols --pid 1234
```

```typescript
import { createPerfAnalyzer } from "cli-debugger/perf";

const analyzer = createPerfAnalyzer({ allowDestructive: false });
const target = await analyzer.probe.pid(3421);
const summary = await analyzer.heap.summary(target);
const report = await analyzer.compose.checkup(target);
```

### 性能分析的编程入口（SDK）

底层分析器 `createPerfAnalyzer`（`cli-debugger/perf`）适合直接调用原子能力；面向应用集成请优先使用高层门面 `PerfClient`（`cli-debugger/sdk/perf`），它聚合了目标解析、执行器选择、组合工作流、运行存档、门禁、持续观测与报告导出：

```typescript
import { createPerfClient } from "cli-debugger/sdk/perf";

const perf = createPerfClient({ config: { allowDestructive: false } });

// 任意目标形式：PID、进程名、端点串、{ pid } 或协议 hint
const report = await perf.checkup(3421);
console.log(perf.format.markdown("checkup", report));

// 能力级入口，等价于 `dap perf run <capability>`
const stat = await perf.run("cpu.stat", 3421, { durationMs: 5000 });

// 订阅事件（profile 事件携带结果与耗时）
perf.events.on("profile", (e) => {
  console.log(e.capability, e.durationMs, e.result);
});
```

在调试会话中可直接通过 `dbg.perf` 获取绑定了当前会话目标提示的客户端：

```typescript
const target = await dbg.perf.resolve();       // 从调试会话推断目标
const profile = await dbg.perf.cpuProfile(target);
```

> 说明：`PerfClient.analyzer` 暴露底层 `PerfAnalyzer` 作为逃生舱；`PerfClient.run(name, target, options)` 覆盖 `dap perf run` 的规范能力，推荐作为统一执行入口。通过 SSH runner 执行时，仅支持确实会将命令下发到远端的能力（rust/dotnet/ruby/php/native 等），其余能力应改用端点式目标（pprof/CDP/JMX）或在目标主机执行，否则会显式报错而非静默本地执行。

高风险命令（`dump`、`histo --live`）需同时滿足 `allowDestructive` 与显式 `--yes`，否则拒绝执行。退出码：0 成功、1 输入/常规错误、2 连接失败或目标不可达、3 协议错误或工具不可用、4 命令失败或权限不足、5 内部错误、6 告警（`watch --fail-on-alert`）、7 门禁失败（`gate`）、124 等待超时（`await`）、130 用户中断。

### 远端 JVM 可达性矩阵

| 发起方 | JMX 端口可达 | 生效路径 |
| ------ | ------------ | -------- |
| CLI 本机 | 是 | `dap perf run gc.jfr --jmx service:jmx:...`（本方案：clone + readStream 直读流） |
| CLI 本机 | 否，daemon 主机可达 | 不适用——daemon 同样需要 RMI 能力；在目标主机跑 `dap perf` 或用 daemon `perfRun` 走本地 jcmd |
| 都不可达 | 否 | 开 `jstatd`（仅 GC 计数器）/ 在目标主机执行（全量），明确报错不静默 |

说明：纯 RMI 明文传输口令与 JFR 数据，须经跳板机或专网，勿直连公网；生产目标建议固定 `-Dcom.sun.management.jmxremote.rmi.port=<port>` 并放行该端口；JFR 控制操作需要 JMX readwrite 角色（如 controlRole），readonly 角色会被拒绝；口令仅接受环境变量（`DEBUGGER_PERF_JMX_USER` / `DEBUGGER_PERF_JMX_PASSWORD`）与 `--jmx-user` / `--jmx-password`，永不写入配置文件、日志与报告。

### 安全说明

默认 socket 位于 `$XDG_RUNTIME_DIR`（用户私有运行时目录，POSIX；Windows 为命名管道）。没有该变量时使用 `$TMPDIR/cli-debugger-<uid>/` 私有目录（权限 0700），socket 文件权限为 0600。daemon 启动时会校验目标路径必须是 socket 文件，不会删除普通文件。daemon 的远程调用采用方法白名单，未列入白名单的方法会被拒绝。

daemon 启动时生成随机 token 并写入 socket 旁的 0600 token 文件，客户端握手时自动校验；`dap daemon start --no-auth` 可关闭认证（仅供测试环境使用，任何本地进程都能访问该 daemon）。

`output` 对以下会话可用：DAP 适配器会话（协议 output 事件），以及 daemon 托管的 launch 会话（目标进程 stdout/stderr 按行捕获进事件缓冲）；对 JDWP/DLV attach 会话会明确返回不支持，而不是静默为空。

## 开发

### 安装依赖

```bash
npm install
```

### 构建

```bash
npm run build
```

### 测试

```bash
npm run test
```

### 类型检查

```bash
npm run typecheck
```

## 技术栈

- **TypeScript 6.0.x** - 类型安全的 JavaScript 超集
- **Zod 4.3.6** - 运行时类型验证
- **Vitest 4.1.x** - 快速的单元测试框架
- **Node.js >= 22.0.0** - 运行时环境

## License

MIT
