# CLI Debugger SDK Examples

本目录包含 cli-debugger SDK 的可运行示例脚本，随 npm 包一起发布。

## 前置要求

- Node.js 22+（与 package.json 的 `engines` 一致；`engines` 默认仅警告不拦截，请自行确认版本）
- 一个运行中的调试目标（JDWP、debugpy、Delve、LLDB 或 Node.js inspector）

## 运行方式

示例通过包自引用（self-reference）从 `cli-debugger` 的 `dist/` 产物导入。仓库内开发时需先构建：

```bash
npm install
npm run build

# 运行一个 TypeScript 示例
npx tsx examples/basic-java.ts
```

作为 npm 包安装时（全局或局部），无需构建步骤，直接：

```bash
npx tsx node_modules/cli-debugger/examples/basic-java.ts
```

## 示例总览

### 基础用法

| 示例 | 说明 | 协议 |
|---|---|---|
| [basic-java.ts](./basic-java.ts) | 连接 Java JDWP 目标，设置断点、单步执行、检查变量 | JDWP |
| [basic-python.ts](./basic-python.ts) | 连接 debugpy 目标，使用断言 | debugpy |

### 高级特性

| 示例 | 说明 | 特性 |
|---|---|---|
| [advanced-watch.ts](./advanced-watch.ts) | 变量与表达式监视、变更检测 | Watch、Monitoring |
| [advanced-assert.ts](./advanced-assert.ts) | 全部断言类型，用于自动化验证 | Assertions |
| [headless-automation.ts](./headless-automation.ts) | 无 CLI 的程序化调试，使用 query/format 模块 | Query、Format、Automation |

无头调试闭环（launch → waitForStop → inspect → terminate）与 daemon 模式的完整示例见项目 README「SDK 用法」一节。

## SDK API 速查

```typescript
import { Debugger, Presets, ConfigBuilder, detectProtocol } from "cli-debugger";

// 创建并连接
const dbg = new Debugger(Presets.jdwp(5005));
await dbg.connect();

// 执行控制
await dbg.continue();
await dbg.pause();
await dbg.stepInto();
await dbg.stepOver();
await dbg.stepOut();

// 断点
const bp = await dbg.breakpoint("App.java:42");
await dbg.removeBreakpoint(bp);
const allBps = await dbg.breakpoints();

// 数据检查
const locals = await dbg.locals();
const stack = await dbg.stack();
const threads = await dbg.threads();
const result = await dbg.evaluate("someExpression");

// 事件
dbg.on("breakpoint", (event) => console.log(event));
dbg.on("output", (event) => console.log(event));
dbg.on("error", (event) => console.error(event));

// Watch
const watch = await dbg.watchVariable("count", (oldVal, newVal) => {
  console.log(`count: ${oldVal} → ${newVal}`);
});
dbg.unwatch(watch);

// 断言
await dbg.assert.variable("count", 5);
await dbg.assert.expression("count + 1", 6);
await dbg.assert.paused();
await dbg.assert.topFrame("App.main");

// 格式化
console.log(dbg.format.variable({ name: "x", type: "int", value: 42 }));
console.log(dbg.format.stack(await dbg.stack()));

// 从文件与环境变量解析连接配置（TOML + DEBUGGER_*）
import { resolveDebugConfig } from "cli-debugger";
const config = await resolveDebugConfig({ port: 5006 });

// 程序化配置
const config2 = new ConfigBuilder()
  .protocol("jdwp")
  .host("10.0.0.1")
  .port(5005)
  .timeout(60000)
  .build();

// 协议自动探测
const protocol = detectProtocol("main.go"); // "dlv"

// 断开
await dbg.disconnect();
```

## CI/CD 集成

示例可用于 CI/CD 流水线做自动化调试：

```bash
# 启动带调试器的目标，运行测试，收集结果
java -agentlib:jdwp=transport=dt_socket,server=y,suspend=y,address=*:5005 App &
npx tsx examples/headless-automation.ts
```
