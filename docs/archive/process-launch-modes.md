# 进程启动形态与停止语义矩阵

日期：2026-12-09
位置：归档快照。起因是 Go e2e 发现 `go run` fixture 在 teardown 后残留孤儿进程，
顺带把全仓启动点按“wrapper / 直连”清点一遍。本文件界定两类形态、各自的停止
要求，以及“差异合理、stop 不分模式是漂移”的结论，供后续新增工具集成时参考。

## 启动形态定义

- **直连**：spawn 的进程就是干活的进程。杀 pid 等于杀目标，无残留问题。
  如 `java -agentlib`、`node --inspect`、`python -m debugpy`、`ruby -e`。
- **Wrapper**：spawn 的是监管者，真干活的是它的子进程。只杀 wrapper pid
  会留下孤儿，必须发整组信号。分三种成因：
  - 工具链自带：`go run` / `go test`（先编译再监管子进程）、`dlv debug/exec`
   （监管 debuggee）、valgrind 系（被监管执行目标）。
  - 协议/架构自带：lldb python bridge（常驻 adapter，目标由 lldb 在其进程内拉起）、
    watchdog shim（daemon 故意套一层做守护）。
  - 故意长生：daemon autostart（就是要活过父进程）、ssh 远端执行（组信号过不了机器边界）。

## 产品代码清单（`src/`）

| 启动点 | 形态 | 停止机制 | 结论 |
| --- | --- | --- | --- |
| `LocalCommandRunner`（valgrind / perf / async-profiler / pprof 渲染 / jhsdb 等一切叶子工具） | 直连为主，valgrind 实为 wrapper | `detached` + 负 pid 整组杀，超时与 cancel 同路径 | 已统一，无问题 |
| `ManagedTarget` + watchdog shim（daemon 托管目标） | wrapper（shim 套目标） | shim 拥有进程组，`stop()` 按组发信号 + 等组排空 | 参照实现，无问题 |
| `runGoBench` 的 `go test` | wrapper | 超时前只杀 wrapper | 漂移，已修：`detached` 启动 + 超时整组 SIGKILL |
| lldb python bridge | adapter-wrapper | 先发 `disconnect`（协议层清目标）再杀 bridge | 顺序正确，无问题 |
| `node.launch()`（`node --cpu-prof …`） | 直连 | `detached + unref`，fire-and-forget，寿命归调用方（返回 pid） | 设计如此，无问题 |
| `python.renderPstats` 等一次性渲染 | 直连 | 等 `close` 事件收结果，进程自退出 | 无问题 |
| `daemon/autostart` | 故意长生 | idle-timeout / 显式协议停服 | 设计如此，无问题 |
| ssh-runner | 跨机器 wrapper | 只能杀本地 ssh 端，远端进程够不着 | 天然边界，不动 |

## e2e 清单（`tests/`）

| 启动点 | 形态 | 停止机制 | 结论 |
| --- | --- | --- | --- |
| `go run`（pprof / fgprof fixture） | wrapper | 曾用裸 `kill(pid)`，孤儿实证成灾 | 已修：`spawnGrouped` + `stopTree`，复测零残留 |
| `dlv debug`（`go-launch.ts`） | wrapper | 曾只杀 dlv；正常路径靠“先 disconnect 杀 inferior”掩盖 | 已加固：分组启动 + `stopTree`，覆盖异常路径 |
| `java -agentlib` / `node --inspect` / `python -m debugpy` / `ruby -e` / `dotnet *.dll` / `jstatd` / 各 sleepers | 直连 | pid 杀足够 | 无问题，不动 |
| `stopChild`（`language-toolchain.ts`） | 直连对象 | SIGKILL 单杀 | 够用，不动 |
| `tests/e2e/fixtures/process-tree.ts`（新增） | — | `spawnGrouped` / `signalTree` / `stopTree`：POSIX 组信号 + Windows 回退 + SIGTERM→等排空→SIGKILL | 与 `runner.ts` / `ManagedTarget` 同构 |
| `tests/e2e/fixtures/process-tree.test.ts`（新增） | — | 锁定“pid-only 必留孤儿 / 整组必排空”对照 | 回归网 |

## 工具本身差异（逐项备注）

- **Go（`run` / `test`）**：wrapper 形态是铁律——永远先编译出子二进制再监管。
  附带坑：`go test` 超时必须整组杀，否则 benchmark 二进制继续跑占资源；
  fgprof 挂在 `/debug/fgprof`，是 pprof 端点的兄弟而非子资源（曾拼出
  `/debug/pprof/fgprof` 导致必 404，已修）。
- **Delve（`debug` / `exec`）**：supervise + ptrace 形态。正常 disconnect 会先杀
  inferior，所以只杀 dlv 平时不爆雷；但 launch 成功而 connect 失败的异常路径
  会孤儿——这正是分组停止要覆盖的。
- **debugpy / node-inspect / java-agent**：进程内生效，直连。注意 debugpy 把每个
  TCP 探测当成一次真实调试会话（本仓已有 2s 等待代替探测的特例）。
- **dotnet（`dotnet Foo.dll`）**：muxer 进程内加载 CLR，不是 wrapper，别误判。
- **valgrind 系**：名义上是“工具”，实际 supervise 目标，好在统一走了
  `LocalCommandRunner`，天然 immune。
- **lldb bridge**：adapter 常驻形态，停止顺序必须是“协议 disconnect 在前、杀进程
  在后”，颠倒即孤儿。
- **ssh 远端**：本地只能杀 ssh 客户端，远端工具进程的生死不在本机语义内，
  超时清理远端残留需要远端侧配合，不在本矩阵解决范围内。

## 新增集成时的判定规则

1. 先判定形态：新工具是直连还是 wrapper（看它是否 fork/exec 子进程，
   看文档不够——`go run`、`dotnet`、`debugpy` 三个例子说明名字会骗人，
   必须用真实链验证：起一个，杀 wrapper，看子进程是否还活着）。
2. wrapper 一律走整组停止：产品代码用 `LocalCommandRunner` 或照
   `ManagedTarget.signalGroup` 实现；e2e 用 `fixtures/process-tree.ts`。
3. 直连保持现状，不要为了“统一”给直连进程加分组启动（无收益，只加复杂度）。
4. 孤儿验证法（本轮用过的）：基线清零 → 跑用例 → 查残留进程 + 查端口占用。
   `go run` 类 wrapper 在 CI 跑多次后会在固定端口上堆出“一串同名进程”，
   是这类 bug 的典型尸体特征。

## 本轮修复历史（可追溯）

- `src/perf/tools/go-trace.ts`：`runGoBench` 超时改整组 SIGKILL。
- `tests/e2e/fixtures/process-tree.ts`：新增共享 stop helper。
- `tests/e2e/fixtures/go-launch.ts`：dlv 分组启动 + `terminateDelve` 改 `stopTree`。
- `tests/e2e/scenarios/perf/go.test.ts`：两个 `go run` fixture 分组启动 +
  `afterAll` 改 `stopTree`；`fgprof` 端点 URL 修正（兄弟路径而非子路径）。
- 验证：`build` / `typecheck` / `eslint src` 通过；src 相关单测 238/238；
  Go e2e 4/4；helper 测试 4/4；从干净基线复测 e2e 零残留、端口全释放。
