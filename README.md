# CLI Debugger

多语言调试 CLI 客户端,采用插件化架构,使用 TypeScript 实现。

## 项目状态

✅ 核心协议层（JDWP/DLV/LLDB/py-debug/js-debug）与会话管理
✅ Daemon 持久会话（IPC + 事件缓冲 + await 语义）
🚧 性能分析设计（docs/perf）

## 项目结构

```
cli-debugger/
├── src/
│   ├── index.ts                   # 主入口（汇出全部公开 API）
│   ├── protocol/                  # 协议层（dap/dlv/jdwp/lldb/py-debug/js-debug）
│   ├── session/                   # 会话管理（SessionManager）
│   ├── sdk/                       # SDK facade（Debugger/查询/断言/格式化）
│   ├── daemon/                    # Daemon 持久会话（服务端/客户端/事件缓冲）
│   ├── ipc/                       # IPC 传输（length-prefixed JSON 帧）
│   ├── cli/                       # CLI 入口（dap 命令）
│   ├── config/                    # 配置加载与校验
│   ├── output/                    # 输出格式化
│   ├── monitor/                   # 进程监控
│   ├── platform/                  # 平台进程操作
│   └── types/                     # 类型定义
├── docs/                          # 设计文档（plans/perf）
├── tests/                         # e2e 测试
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

## 使用示例

### 注册协议

```typescript
import { registerProtocol, createClient } from "cli-debugger";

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

- **TypeScript 5.9.3** - 类型安全的 JavaScript 超集
- **Zod 4.3.6** - 运行时类型验证
- **Vitest 4.0.18** - 快速的单元测试框架
- **Node.js >= 22.0.0** - 运行时环境

## License

MIT
