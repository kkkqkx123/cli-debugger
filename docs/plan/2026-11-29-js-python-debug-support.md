# JS / Python 调试功能补全设计方案

- 日期：2026-11-29
- 状态：已实施（实施注记见文末）
- 范围：`py-debug`（debugpy）与 `js-debug`（JavaScript/TypeScript）两条 DAP/CDP 通路的功能补全
- 关联文档：`docs/extended-features-guide.md`、`docs/daemon/`（daemon 能力集）、`skills/README.md`（状态表）

---

## 1. 背景与目标

项目已具备四条调试协议通路（jdwp / dlv / lldb / DAP），其中 JDWP、DLV、LLDB 为完整自研实现，`py-debug` 与 `js-debug` 基于共享的 `BaseDAPClient`（`src/protocol/dap/client.ts`）。`skills/README.md` 将 DebugPy 与 js-debug 标注为"🚧 桩实现（未完成）"，与实际能力有出入：

- Python 的 attach 链路在 e2e 中可真实运行（依赖 debugpy），但覆盖面窄、缺少业务场景验证；
- JavaScript 链路存在**结构性缺口**：Node `--inspect` 暴露的是 CDP（Chrome DevTools Protocol，WebSocket），不是 DAP，而本项目 `DAPTransport` 只实现了 TCP 连接。当前 e2e 要求用户手工提供"运行中的 js-debug DAP 适配器"（`JS_DEBUG_DAP_HOST/PORT`），默认全部跳过——**整条 js 调试链路从未真正打通**。

### 目标

1. `dap debug py-debug --program app.py` 一条命令完成 launch + 调试（含断点、单步、变量、异常），可自动化验证；
2. `dap debug js-debug --program app.js` 达到同等体验：自动定位/拉起 js-debug 适配器，attach 或 launch Node 目标；
3. 两条链路补齐场景级 e2e 与单元测试，形成可持续维护的 DAP 双通路；
4. 更新项目文档状态（skills/README.md 等），消除"桩实现"的过时标注。

### 非目标

- 不做浏览器调试（Chrome/Edge）、Worker/Worker Threads 多 isolate 调试；
- 不做 remote development（remoteRoot/pathMappings 高级映射）首发支持，仅保留配置透传；
- 不引入 js-debug 适配器的**自动下载**（首发为"定位 + 明确指引"，见 §5.2.4）。

---

## 2. 现状分析

### 2.1 现有能力矩阵

| 能力 | py-debug | js-debug | 说明 |
|---|---|---|---|
| 客户端协议栈 | ✅ BaseDAPClient（TCP） | ✅ BaseDAPClient（TCP） | 断点/单步/栈/变量/eval/异常均已有实现 |
| 目标进程托管 launch | ✅ `buildDebugpySpec`（`src/daemon/launch.ts:229`） | ❌ `buildLaunchSpec` 直接抛 `LaunchError`（`src/daemon/launch.ts:297`） | python 走 `python -m debugpy --listen … --wait-for-client` |
| 适配器获取 | ✅ debugpy 即适配器（pip 包） | ❌ 无适配器定位/拉起机制 | js 需要独立 DAP 适配器进程 |
| 适配器连接形态 | ✅ debugpy 原生 TCP | ⚠️ 官方 js-debug 适配器是 **stdio DAP**，仅 standalone 版提供 `dapDebugServer.js`（TCP） | 见 §5.2 |
| attach 通路 e2e | ✅ basic-debug（3 用例） | ⚠️ 需手工环境变量，默认 skip | `tests/e2e/scenarios/{python,js}/basic-debug.test.ts` |
| 场景级 e2e（bp/step/var/exception） | ❌ 仅有 basic-debug | ❌ 仅有 basic-debug | go/java 均有 4 组场景，py/js 缺失 |
| 异常断点 | ✅ `setExceptionBreakpoints` 已实现（`dap/client.ts:370`） | 同左 | filter 名（如 `uncaught`）依赖适配器上报 |
| hitCount | ⚠️ 映射为 DAP `hitCondition`（`dap/client.ts:341`） | 同左 | 语义差异见 §5.3.3 |
| 输出捕获 | ✅ DAP output 事件 → daemon EventBuffer | 同左 | `DAP_PROTOCOLS`（`src/daemon/backend.ts:54`）已登记 |
| 单元测试 | 1 个文件（`py-debug/__tests__/client.test.ts`） | ❌ 无 | js-debug 连基本单测都没有 |
| 文档状态 | 🚧 标注过时 | 🚧 标注过时 | skills/README.md、README.md 状态表 |

### 2.2 关键差距清单

**Python（P 系列）**

- P1：`dap debug py-debug --program` 的 daemon 托管 launch 未被 e2e 覆盖（现有 e2e 用 fixture 自行 spawn），CLI 全链路未验证；
- P2：异常断点缺场景验证（debugpy 的 filter 名、`exceptionInfo` 行为）；
- P3：`connect()` 中 launch 请求 fire-and-forget（`dap/client.ts:127` 的 `.catch(() => {})`），launch 失败（如 debugpy 未安装、文件不存在）只会表现为后续命令超时，用户无法得到明确错误；
- P4：`initialized` 事件等待无超时（`dap/client.ts:119`），适配器异常时 `connect()` 永久挂起直到 socket timeout；
- P5：hitCondition 语义未验证（debugpy 支持 `=N`/`>=N`/`%N`，纯数字 `N` 的解释可能不同）；
- P6：文档状态过时。

**JavaScript（J 系列）**

- J1：Node --inspect 是 CDP/WebSocket，与 TCP DAP transport 不兼容——**结构性缺口**；
- J2：无适配器定位与拉起机制，`launchCommand` 手工模式体验差且无可执行样例；
- J3：e2e 无真实可运行路径；
- J4：js-debug client 无单测；
- J5：TS 源文件（.ts 直跑）需要 ts-node/tsx 或编译产物，首发仅支持 .js/.mjs/.cjs 直跑，TS 走 sourceMap 透传（非目标，文档说明即可）。

**DAP 公共层（D 系列）**

- D1：launch 失败传播（同 P3/P4，公共修复）；
- D2：`capabilities()` 依赖 initialize body，需为 py/js 补齐能力探测验收；
- D3：`getTargetMetadata`/`getTypeInfo` 等扩展能力在 DAP 上的标注（⚠️ basic）需按适配器实测固化。

---

## 3. 总体思路

py 与 js 共享 `BaseDAPClient`，因此**协议栈层不动或只做公共增强**，工作集中在三层：

```
┌─────────────────────────────────────────────────────────────┐
│  L3 适配器编排（launch.ts / 新增 adapterLocator）             │
│      py: spawn python -m debugpy（已有，补验证）              │
│      js: 定位 js-debug standalone → spawn dapDebugServer.js  │
├─────────────────────────────────────────────────────────────┤
│  L2 DAP 公共层（dap/client.ts、dap/transport.ts）             │
│      launch 失败传播、initialized 超时、hitCondition 语义      │
├─────────────────────────────────────────────────────────────┤
│  L1 语言客户端薄壳（py-debug / js-debug client.ts）           │
│      默认 launchConfig 按请求类型分离（attach/launch 两套）    │
└─────────────────────────────────────────────────────────────┘
```

---

## 4. Python 补全方案

Python 的 debugpy 本身就是 DAP 适配器且原生监听 TCP，链路无结构性风险，工作以**打通、验证、补测**为主。

### 4.1 launch 链路（P1）

现有 `buildDebugpySpec` 保留，补两点：

1. **前置检查**：spawn 前探测 `python3 -m debugpy --version`，失败时给出 `LaunchError("adapter_missing", "debugpy is not installed. Run: pip install debugpy")`，替代 spawn 后超时；
2. **launchArgs 语义核对**：`--wait-for-client` 下 `dap debug` 的连接时序（先 spawn、等端口、再 connect）需与 `daemon/launch.ts` 后半段的端点等待逻辑核对，e2e 直接覆盖该路径。

### 4.2 异常断点（P2）

- `setBreakpoint("exception", undefined, "exception")` 走 `setExceptionBreakpoints({ filters: [filter] })`。当前 filter 名直接取 `location` 参数，对用户不友好；
- 方案：在 `py-debug/client.ts` 覆写/扩展一个 filter 解析层：
  - 默认 filter 集合从 initialize 后的 `capabilities.exceptionBreakpointFilters` 读取（debugpy 返回 `raised`/`uncaught`/`userUnhandled`）；
  - CLI `--break-on-exception` 时若无显式 filter，选择 `uncaught`（py）/`uncaught`（js），其余 filter 通过 `dap break add exception --condition <filterName>` 透传；
  - `capabilities.exceptionBreakpointFilters` 未上报时回退 `["uncaught"]` 并告警。

### 4.3 场景级 e2e（P1/P2）

在 `tests/e2e/scenarios/python/` 下补齐（对齐 go/java 的场景结构）：

| 文件 | 场景 | 断言要点 |
|---|---|---|
| `breakpoint.test.ts` | 行断点命中、条件断点、hitCount | `stopped` 事件、AutoContext 位置正确 |
| `step.test.ts` | step into/over/out、continue --to | 行号推进 |
| `variable.test.ts` | locals、inspect、expandVariable、setField | 嵌套 dict/list 展开 |
| `exception.test.ts` | 异常断点 + exceptionInfo | `stopped(reason=exception)`、异常消息读取 |
| `launch.test.ts` | **daemon 托管 launch 全链路**（`dap debug py-debug --program …` 等价调用） | 输出捕获、stop、restart |

fixtures 复用 `tests/e2e/fixtures/python-launch.ts`，新增一个带异常与循环的示例程序（如 `exceptions_program.py`）。

### 4.4 文档

- `skills/README.md` 状态表：DebugPy → ✅（列明 e2e 前置：`pip install debugpy`）；
- `docs/` 新增 `docs/py-debug/` 快速上手（对照 `docs/dlv/` 风格，可精简为 README + commands-reference 两篇）。

---

## 5. JavaScript 补全方案（重点）

### 5.1 通路选型

| 方案 | 描述 | 优点 | 缺点 | 结论 |
|---|---|---|---|---|
| A. stdio DAP 桥 | 自实现 stdio DAP transport，直接 spawn `js-debug` 适配器（stdio 模式） | 与 VS Code 适配器形态一致 | 每个 CLI 命令需持有适配器子进程生命周期；daemon 需要新增 stdio 会话托管；工程量大 | ❌ 备选 |
| **B. standalone TCP 适配器（推荐）** | 使用 vscode-js-debug 官方 standalone 构建中的 `src/dapDebugServer.js`，以 `node dapDebugServer.js <port>` 启动 **TCP DAP server**，复用现有 `DAPTransport` | 复用全部现有 DAP 栈；适配器进程=普通 daemon 托管子进程，`ManagedTarget`/watchdog/output 全部复用；与 py-debug 架构完全对称 | 依赖适配器定位（见 §5.2.4）；standalone 构建需用户安装 | ✅ 首发方案 |
| C. 自研 CDP 客户端 | 直接基于 `ws` 实现 CDP（对标 jdwp/dlv 的自研风格） | 零适配器依赖，自主可控 | CDP↔DAP 语义映射量大（断点/暂停/栈帧/sourceMap）；需处理 `Debugger.enable` 时序、黑盒脚本、async stack 等；工作量 ≈ 一个新 jdwp 级模块 | ❌ 长期可选，见 §7 |

选型 B 的核心理由：vscode-js-debug 官方支持 standalone 用法（GitHub Release 提供 `js-debug-dap-vX.Y.Z.tar.gz`，内含 `js-debug/src/dapDebugServer.js`，README 明确 `node …/dapDebugServer.js <port>` 以 TCP DAP 监听）。这使 js-debug 与 debugpy 在架构上完全同构：**适配器进程监听 TCP，客户端连 TCP**，现有 daemon 的 `DAP_PROTOCOLS`、output 转发、`HIT_COUNT_PROTOCOLS` 登记全部直接生效。

### 5.2 详细设计（方案 B）

#### 5.2.1 模块布局（新增文件）

```
src/protocol/js-debug/
├── client.ts              # 改造：launchConfig 按 attach/launch 分离（见 5.2.3）
├── adapter.ts             # 新增：适配器定位器（adapter locator）
└── __tests__/
    ├── client.test.ts     # 新增单测
    └── adapter.test.ts    # 新增单测
src/daemon/
└── launch.ts              # 改造：buildJsDebugSpec
```

#### 5.2.2 适配器定位器（`adapter.ts`）

按优先级解析 js-debug 适配器路径（返回包含 `dapDebugServer.js` 绝对路径的结果）：

1. 显式配置：`DebugConfig.adapterPath`（CLI `--adapter-path`）；
2. 环境变量：`CLI_DEBUGGER_JS_DEBUG_ADAPTER`；
3. 本地安装探测（依次）：
   - VS Code 扩展目录：`~/.vscode/extensions/ms-vscode.js-debug-*/`（win32 下对应 `%USERPROFILE%\.vscode\extensions`）；
   - VS Code 内置：VS Code 安装目录 `resources/app/extensions/js-debug/`（macOS/Windows/Linux 各自的安装前缀）；
   - 项目本地：`node_modules/.js-debug/`（用户手动解压 standalone 包到此处）；
4. 均未命中 → 抛 `LaunchError("adapter_missing", …)`，错误信息给出三条安装指引（下载 standalone release / 指定 `--adapter-path` / 指定环境变量）。

定位器纯函数化（输入候选根目录列表），便于单测 mock 文件系统。

#### 5.2.3 launch/attach 编排（`launch.ts`）

`buildLaunchSpec` 对 js-debug 替换当前的抛错逻辑：

```
dap debug js-debug --program app.js --args …
```

采用 **双进程编排**（daemon 托管两个子进程）：

1. **目标进程**（daemon 托管，`ManagedTarget` 复用，输出可捕获、watchdog 可回收）：
   `node --inspect-brk=127.0.0.1:<cdpPort> app.js …`
2. **适配器进程**（daemon 托管）：
   `node <adapter>/src/dapDebugServer.js 127.0.0.1:<dapPort>`
3. 客户端 `connect()` 到 `<dapPort>`，发送 attach 请求：
   `{ type: "node", request: "attach", port: <cdpPort>, localRoot: cwd, remoteRoot: cwd, … }`

`--attach host:port` 模式（目标已在别处运行）：只拉起适配器进程，attach 到远端 CDP 端口。

配置字段约定（写入 `DebugConfig` passthrough）：

| 字段 | 含义 | 默认 |
|---|---|---|
| `adapterPath` | dapDebugServer.js 或其所在 js-debug 目录 | 定位器解析 |
| `cdpPort` | 目标 --inspect 端口 | `config.port + 1000`（可冲突时由 daemon 随机分配） |
| `nodePath` | node 可执行文件 | `process.execPath` |

实现细节：

- 新增 `buildJsDebugSpec(config)`：返回目标进程 spec；适配器 spec 通过新增的 `buildAdapterSpec` 返回，`daemon/server.ts` 的 launch 流程按"目标 + 适配器"两个 `ManagedTarget` 顺序 spawn、等待双端口就绪后 createSession（对 launch 时序的具体接入点，实现时以 `daemon/launch.ts` 现有端点等待逻辑为准）；
- `cdpPort` 分配：默认派生 + EADDRINUSE 重试（复用 daemon 端口探测逻辑，如有）。

#### 5.2.4 适配器获取指引（不做自动下载）

首版不实现自动下载（避免引入网络依赖与版本管理复杂度）。`adapter_missing` 错误信息给出：

```text
js-debug adapter not found. Install one of:
  1. Download standalone build:
     https://github.com/microsoft/vscode-js-debug/releases
     unzip js-debug-dap-vX.Y.Z.tar.gz to <dir>, then pass --adapter-path <dir>/js-debug
  2. Set environment variable CLI_DEBUGGER_JS_DEBUG_ADAPTER to the adapter directory
  3. If you use VS Code, the bundled adapter is auto-detected
```

自动下载列为后续增强（§7）。

#### 5.2.5 e2e 场景（J3）

在 `tests/e2e/scenarios/js/` 补齐，前置检查改为 `adapter.ts` 定位器 + `node --version`，定位成功即可跑（不再要求手工环境变量，`JS_DEBUG_DAP_HOST/PORT` 保留为手动覆盖通道）：

| 文件 | 场景 | 断言要点 |
|---|---|---|
| `basic-debug.test.ts` | 改造 | 用定位器自动拉起，断言 metadata/threads/close |
| `breakpoint.test.ts` | 行断点/条件断点 | js-debug 返回 verified、`stopped` 事件 |
| `step.test.ts` | step over/into、continue | 行号推进 |
| `variable.test.ts` | locals、嵌套对象展开、eval | 变量值与类型 |
| `exception.test.ts` | uncaught 异常断点 | `exceptionInfo` 消息 |
| `launch.test.ts` | daemon 双进程托管 launch | 输出捕获（output 事件）、stop 后目标退出 |

fixtures：`simple_app.js` 保留，新增 `exceptions_app.js`（throw + try/catch 混合）。

---

## 6. DAP 公共层增强（D 系列）

均落在 `src/protocol/dap/client.ts`，对 py/js 同时生效，也提升其他 DAP 协议健壮性：

1. **launch 失败传播（P3/J 依赖）**
   - 保存 launch 请求 promise；`initialized` 事件到达前若请求 reject/timeout，转为 `APIError(ConnectionError)` 抛出；
   - 适配器返回失败 response（`success:false`）时，将 `message` 原样包装抛出。
2. **initialized 等待超时（P4）**
   - `Promise.race` 加 `config.timeout` 上限；超时抛 `APIError(ConnectionError, "adapter did not emit initialized event within timeout")` 并清理 transport。
3. **hitCondition 语义（P5）**
   - 维持 `hitCount → hitCondition "=N"` 映射（`=N` 是 debugpy 与 js-debug 都支持的精确语义，纯数字 `N` 在 js-debug 中按次数命中、在 debugpy 中按 `>=N`，`=` 前缀消歧）；
   - 补单测固定该行为，并在 `docs/extended-features-guide.md` 能力矩阵标注。
4. **异常断点 filter 协商（§4.2）**
   - BaseDAPClient 缓存 `exceptionBreakpointFilters`；`setBreakpoint(…, "exception")` 的 filter 支持别名（`uncaught`→适配器 filter），未匹配时回退第一个 filter 并告警。

---

## 7. 任务拆解与验收标准

### 阶段 0：DAP 公共层（先行，~0.5 天）

| # | 任务 | 验收 |
|---|---|---|
| 0.1 | launch 失败传播 + initialized 超时 | 单测：mock transport 超时/失败响应，`connect()` 抛 `APIError` 且 transport 清理 |
| 0.2 | exceptionBreakpointFilters 协商 | 单测覆盖别名映射与回退 |
| 0.3 | hitCondition `=N` 语义固定 | 单测 + 文档更新 |

### 阶段 1：Python 补全（~1 天）

| # | 任务 | 验收 |
|---|---|---|
| 1.1 | debugpy 前置检查与明确报错 | 无 debugpy 环境 `dap debug py-debug --program x.py` 报可读错误 |
| 1.2 | daemon 托管 launch e2e（launch.test.ts） | e2e 绿 |
| 1.3 | breakpoint/step/variable/exception 场景 e2e | 4 组场景 e2e 绿（`npm run test:e2e`，python 可用环境） |
| 1.4 | skills/README.md 与 docs/py-debug/ 文档 | 状态表更新，快速上手可照做 |

### 阶段 2：JavaScript 补全（~2 天）

| # | 任务 | 验收 |
|---|---|---|
| 2.1 | `adapter.ts` 定位器 + 单测 | 单测覆盖 4 级优先级与未命中报错 |
| 2.2 | `buildJsDebugSpec`/`buildAdapterSpec` + daemon 双进程编排 | 单测 + 手工验证 `dap debug js-debug --program tests/e2e/fixtures/js/simple_app.js` 全流程 |
| 2.3 | js-debug client 单测（attach/launch 配置分离） | `npm run test:unit` 覆盖 js-debug 目录 |
| 2.4 | 6 组 e2e 场景 | 有适配器环境全绿；无适配器环境跳过并打印安装指引 |
| 2.5 | skills/README.md、README.md 状态表更新 | 文档与实现一致 |

### 阶段 3：收尾（~0.5 天）

- `docs/extended-features-guide.md` 能力矩阵按实测固化 py/js 两列；
- `npm run typecheck && npm run lint && npm run test:unit` 全绿；
- 更新 `function-gap-analysis.md` 中 py/js 相关条目。

### 总验收标准

1. 两条命令体验一致：
   - `dap debug py-debug --program app.py` → 断点/单步/变量/异常/输出全可用；
   - `dap debug js-debug --program app.js` → 同上（适配器就绪时）；
2. e2e：python 场景 5 组、js 场景 6 组全部自动化（无外部手工环境变量依赖）；
3. 单测新增 ≥ 5 个文件（dap 公共层、js-debug client、adapter、launch spec）；
4. 文档状态表与实现一致，不再出现"桩实现"标注。

---

## 8. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| standalone js-debug 版本行为差异（dapDebugServer 参数/端口绑定） | 连接失败 | 定位器记录适配器版本（读取 package.json），e2e 对版本做 smoke 断言；文档锁定已验证版本范围 |
| `cdpPort` 派生端口冲突 | launch 失败 | EADDRINUSE 重试 + 显式 `--cdp-port` 覆盖 |
| debugpy/js-debug 输出事件行为差异（RedirectOutput 等） | 输出捕获不完整 | launch.test.ts 固化行为；必要时按协议在 launchConfig 差异化 debugOptions |
| daemon 双进程编排改动波及既有协议 | 回归 | 阶段 2 编排改动收敛在 js-debug 分支 + `daemon-e2e/lifecycle.test.ts` 回归 |
| `waitForEvent` 单消费者与 output 事件交织 | py/js 事件丢失 | 复用 daemon EventBuffer 现有机制，launch.test.ts 验证 output 与 stopped 不互斥 |
| 无适配器环境 CI | js e2e 不可跑 | 定位失败自动 skip + 打印指引（保持现有"目标不可用自动跳过"约定） |

---

## 9. 后续演进（不在本方案范围）

- CDP 直连客户端（方案 C）：消除适配器依赖，可作为 `js-cdp` 独立协议注册，复用 `supportedLanguages`/注册中心机制；
- js-debug 适配器自动下载与版本缓存（`CLI_DEBUGGER_ADAPTER_CACHE` 目录约定）；
- TS 直跑支持（ts-node/tsx 注入或 sourceMap 映射）；
- 浏览器目标（Chrome attach）复用方案 C 的 CDP 栈。

---

## 10. 实施注记（2026-11-29）

实施方案与上文设计存在一处重大选型变更，并沉淀了若干实证结论：

### 10.1 js 通路改用方案 C（自研 CDP 客户端）

设计阶段推荐的方案 B（js-debug standalone `dapDebugServer.js` TCP 桥）在实测中被否定，原因是三条独立实证：

1. **attach 模式**：`node --inspect-brk` 目标下，适配器 attach 后 `threads` 恒为空、断点 "Unbound"、`continue` 报 "Unknown request"——CDP 会话从未真正建立；
2. **launch 模式**（适配器自行 spawn 目标）：`threads` 等核心请求直接超时（适配器主循环疑似阻塞）；
3. **入口暂停不生效**：`--inspect-brk` 的"暂停在第一行"对第三方直接 CDP attach 不触发（`Debugger.enable` 后 3 秒无 `paused`/`scriptParsed`，V8 处于非暂停态）——这也解释了 1 的症状。

因此 js-debug 客户端改为 **方案 C：直连 Node.js inspector 的 CDP WebSocket 端点**（复用项目既有 `ws` 依赖，与 jdwp/dlv 自研协议栈风格一致）：

- 新增 `src/protocol/js-debug/cdp-transport.ts`（`/json/list` 发现 + JSON-RPC over WebSocket）；
- 新增 `src/protocol/js-debug/cdp-client.ts`（实现 `DebugProtocol` + `ExtendedDebugProtocol`，仅依赖 Debugger/Runtime/Log 三个域）；
- 不再需要外部适配器进程：`buildAdapterSpec`/适配器定位器已移除，`launchTarget` 回归单进程托管。

### 10.2 目标启动模式：`--inspect-brk` → `--inspect` + 附着窗口

由于 `--inspect-brk` 的入口暂停对直接 attach 不生效，js 目标改为 `node --inspect=<cdpPort>` 启动即运行，e2e fixture 在入口放置睡眠窗口（`await sleep(3000)`），调试器在窗口内 attach 并设置断点，目标随后自动命中——与 debugpy 的 `--wait-for-client` 流程语义对称。

### 10.3 Node/V8 行为实证结论（写入实现注释）

- **断点命中的 `paused.reason` 为 `"other"`**（非 `"breakpoint"`），但 `hitBreakpoints` 数组可靠——据此判定断点命中；
- **async 函数中的 uncaught 异常**报 `reason="promiseRejection"`，`data.description` 含异常信息；
- **条件断点（`condition` 参数）在本环境静默失效**——改为客户端侧模拟：断点无条件下发，每次命中后用 `Debugger.evaluateOnCallFrame` 求值条件，不满足则自动 resume（与 hitCount 模拟同构）；
- **hitCount 映射为 `hitCondition "=N"`**（DAP）与客户端计数模拟（CDP）两条路径均已实现并有 e2e 固化；
- **探测连接污染**：debugpy 会把每个 TCP 探测连接当作真实调试会话（甚至导致进程退出）——`launchTarget` 对 debugpy 使用固定宽限期而非端口探测；CDP 端口探测对 node 无害，保留。

### 10.4 验收结果

- `dap debug py-debug --program app.py`：attach + daemon 托管 launch 全链路可用；
- `dap debug js-debug --program app.js`：attach + daemon 托管 launch 全链路可用，零外部适配器依赖；
- e2e：python 12/12、js 12/12 全部通过（场景覆盖 basic/breakpoint/conditional/hitCount/step/variable/fields/eval/exception/managed-launch/output-capture）；
- 单测：982/982 全部通过（新增 adapter、launch-js、connect-failure、js client 事件映射等测试）；
- `npm run typecheck`、`npm run lint`（0 errors）通过。

### 10.5 复验注记（2026-11-29，方案 B 放弃决策审计）

以裸 CDP WebSocket 客户端（node v22.11.0）复验 §10.1 三条实证，结论：

- **实证 3 成立，表述修正**：`--inspect-brk` 目标被直连 attach 后确实不可用——但 `scriptParsed` 事件正常到达（原文"无 `paused`/`scriptParsed`"有误）。准确症状：`paused` 事件永不到达、`Debugger.resume` 被拒（"Can only perform operation while paused"）、`Debugger.pause` 与 `Runtime.runIfWaitingForDebugger` 均无效、目标永久冻结（stdout 无输出、进程不退出）。对照组 `--inspect` 目标的 pause→paused→resume 闭环完全正常。
- **实证 1 为实证 3 的下游效应**：适配器 attach 的实验目标同样是 `--inspect-brk` 启动的，目标冻结导致 CDP 会话异常，并非适配器独立失败的证据。
- **实证 2 未能复验**（需 vscode-js-debug standalone 环境），且实验时项目 DAP 客户端存在 §6 P3/P4 缺陷（launch fire-and-forget、initialized 无超时），存在被客户端缺陷污染的可能；如需复活方案 B，须先在干净环境复验此条。
- **新发现（已用于修复）**：`--inspect` 目标上 `Debugger.enable → Debugger.pause → paused(reason=other) → Debugger.resume` 闭环可用——据此在 js-debug 客户端实现入口暂停（entry pause），见 `docs/plan/2026-11-29-js-debug-fix-plan.md` §3.1。
