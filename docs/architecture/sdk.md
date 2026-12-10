# SDK 编程面指南

`src/sdk/` 是面向编程用户的公共门面：链式、事件驱动的 `Debugger` 主类，配 `query`、`assert`、`format`、`config`、`perf` 子模块。与 `dap` CLI 是两条并列消费面：两者共享 `SessionManager` 与 daemon 通道，互不依赖对方上层封装，仅复用 `query.readSourceContext` 与 `config.detectProtocol` 两个工具。

## 入口

`src/sdk/index.ts` 导出主类、事件类型、配置、查询、断言、格式化与性能门面。各子模块文件：`debugger.ts`（主类）、`group.ts`（多目标编排）、`logpoint.ts`（日志点）、`launch.ts`（拉起与附加的配置归一化）、`output.ts`（输出采集）、`events.ts`（事件与等待类型）。

## 生命周期

连接类入口按场景选用：`connect`（直连）、`connectViaDaemon`（会话托管在 daemon）、`launch`（拉起目标）、`attach`（附加现存目标）。实例方法 `useDaemon` 将已有实例切到 daemon 模式，`attachDaemonSession` 附着 daemon 中已有会话，`disconnect` 可选保留 daemon 会话，`terminate` 结束目标并清理，`restart` 按原参数重启，`sessions` 与 `switchSession` 管理多会话。

配置语义见下文配置系统一节：无参连接自动走文件与环境变量合并链，显式传入配置则不做隐式合并，拉起与附加要求显式给出目标。

## 链式与事件

`setSourceContextLines`、`useThread`、`useFrame` 返回实例自身，可链式调用。`on`、`off`、`once` 订阅断点、输出、线程与状态事件。`waitForStop` 带超时等待停下事件，`output`、`drainOutput`、`clearOutput` 管理输出缓冲，`replayEvents` 按序号回放事件。

## 调试操作

执行控制（`continue`、`pause`、`stepInto`、`stepOver`、`stepOut`、`continueTo`）返回自动上下文。断点覆盖行断点、条件断点、异常断点、日志点、数据断点、命中统计与断点导出导入，配启用与禁用。检查覆盖线程、调用栈、线程状态、局部变量、表达式求值、变量展开、类型信息、符号、目标元数据与批量线程信息，`setField` 写回字段值。

## 子模块

`query` 提供富数据检查的创建函数，`assert` 提供面向测试的断言，`format` 提供字符串渲染（CLI 文本表格输出在 `src/cli/formatter.ts`，另行实现）。`DebuggerGroup` 做多目标串行与并行编排。`launch.ts` 的归一化函数把拉起与附加选项转为连接配置，`resolveLaunchProtocol` 按程序路径推断协议。

## 性能绑定

`perfAsync` 与 `dbg.perf` 给出绑定当前会话目标提示的性能客户端。面向应用集成优先用 `PerfClient` 高层门面，`analyzer` 属性作为底层逃生舱。实现细节见 `perf-domain.md`。
## 配置系统

配置来自 TOML 文件与环境变量，经 Zod 校验后合并。`src/sdk/config/` 下按职责拆分：`loader.ts`（文件与环境加载）、`builder.ts`（编程式构造）、`presets.ts`（预置与协议推断）、`validator.ts`（校验）、`paths.ts`（目录解析）。

### 合并优先级

从低到高依次为：Zod 模式默认值、全局配置（`~/.config/debugger/config.toml` 的 `[defaults]` 表）、项目配置（`.debugger.toml`）、`DEBUGGER_*` 环境变量、命令行选项或显式参数。完整环境变量清单见 `docs/guides/deployment.md`。

### 入口语义

`resolveDebugConfig` 读文件与环境变量并与显式覆盖合并，是需要混合语义时的显式表达。`Debugger.connect` 与 `connectViaDaemon` 无参调用时自动走合并链，显式传入配置则行为不变，不做隐式部分合并。`Debugger.launch` 与 `attach` 要求显式给出目标，不自动读取配置。目录覆盖通过 `getConfigPath`、`getCachePath`、`getLogPath` 解析，支持环境变量覆盖。

### 协议推断

`detectProtocol` 按程序扩展名推断协议：Go 源文件对应 Delve，Java 相关对应 JDWP，Python 对应 py-debug，JavaScript 与 TypeScript 系列对应 js-debug，C# 对应 dotnet，Ruby 对应 ruby，PHP 对应 php，C、C++、Rust 等与无扩展名二进制对应 LLDB。CLI 的 `debug --program` 共用该映射。

### 预置默认端口

各协议预置的默认端口按协议惯例取值，主机默认回环地址，超时默认三十秒。具体数值以 `presets.ts` 为准，调用时可覆盖主机与端口。
