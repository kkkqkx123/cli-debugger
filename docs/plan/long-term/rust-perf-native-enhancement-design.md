# Rust perf 原生局部增强设计（P2）

> 状态：**仅设计，暂不实施**。本文档收窄 Rust 在本项目中的角色：不做全量迁移、不提供 PyO3 Python 绑定（Python 用户走 daemon IPC，见 [cross-language-sdk-and-cli-startup-design.md](../cross-language-sdk-and-cli-startup-design.md) 的 P0），Rust 仅作为 perf 域的 CPU 密集环节的原生加速与能力扩展。

## 1. 范围与非目标

### 1.1 范围

仅 perf 能力域中**已证实 CPU 密集且与外部工具链解耦**的处理环节：

| 优先级 | 组件 | 现状（TS） | Rust 收益 |
| --- | --- | --- | --- |
| R1 | 栈采样折叠（collapsed 栈解析/合并/排序） | `perf/parsers`，逐行解析 fold 数据 | 10-100x；大样本（>100 万采样）下从秒级进入百毫秒级 |
| R2 | 符号化管线（地址→符号映射、demangle、inline 展开） | `perf/analysis/native`，调用 addr2line/nm 等 | 减少外部进程往返；增量符号缓存常驻 |
| R3 | 火焰图聚合与 diff（flame graph 构建、baseline/current 对齐、trend 统计） | `perf/compose`、unified metrics | O(n) 内存控制与大样本 diff |
| R4（远期） | 无外部依赖的原生采样器 | 依赖 perf/gdb/async-profiler 等 | 对标 async-profiler 的 attach 采样；高风险高价值，单独立项评估 |

### 1.2 非目标

- 不重写协议层（JDWP/DLV/LLDB/DAP）、CLI、daemon、SDK 门面；
- 不迁移 perf 域的"外部工具编排"部分（spawn jcmd/gdb/perf/valgrind、报告渲染）——瓶颈在外部进程，Rust 化无收益；
- 不提供 PyO3/FFI-Python 绑定：Python 侧集成走 P0 的 daemon IPC 客户端；
- 不引入运行时 Rust 依赖到 npm 包：Rust 产物编译为预构建 optionalDependencies（见 §4），无工具链的环境回退 TS 实现。

## 2. 架构

```
src/perf/                        native/ (cargo workspace，新增)
  parsers/    ─┐                 ┌─ native-stack/crate
  analysis/   ─┼─ napi-rs ──────▶│  fold 解析/合并/diff
  compose/    ─┘  (optional)     └─ native-symbol/crate
       │                            符号化/缓存
       └── 回退：TS 纯实现（默认路径不变）
```

- **接入层**：`napi-rs` 生成 `.node` 原生模块，发布为 npm optionalDependencies（`@cli-debugger/native-linux-x64-gnu` 等平台包模式，与 esbuild/swc 一致）；加载失败或平台缺失时静默回退 TS 实现（perf 域已有 capability gate 机制，复用）。
- **输入输出契约**：FFI 边界只传 JSON 字符串或 bytes（collapsed 文本、符号表、聚合结果），不复杂数据结构跨界；错误以 `{ code, message }` 返回，映射为 `PerfError`（`perf.*` 前缀码规则不变）。
- **确定性**：同一输入下 Rust 与 TS 实现输出逐字节一致（含排序稳定性），由 golden 契约测试保证，回退路径无缝。

## 3. 分阶段路线

| 阶段 | 内容 | 验收 |
| --- | --- | --- |
| S0 | 基线基准：对现网规模样本（10⁴-10⁶ 采样）建立 TS 版耗时/内存基线 | 基准报告入库 |
| S1 | R1 栈折叠：native crate + napi + 回退 + 契约测试 | 一致性 100%；≥10x @ 10⁶ 采样 |
| S2 | R3 火焰图聚合与 diff | 同上验收模式 |
| S3 | R2 符号化：缓存层 + 增量符号化 | 符号化往返次数下降 ≥80% |
| S4 | （独立评审后）R4 原生采样器可行性 PoC | 另立安全评审文档 |

## 4. 发布与回退

- 平台包矩阵：linux-x64-gnu/musl、linux-arm64-gnu/musl、darwin-x64/arm64、win32-x64-msvc；CI 交叉编译（cargo-cross / zig）；
- npm 依赖关系：主包 `optionalDependencies` 引用平台包，加载顺序 `napi → 回退 TS`，回退不告警（能力探测日志走 perf diagnostics）；
- 回滚：发布开关（config `perf.nativeEngine: "auto" | "ts" | "native"`，默认 auto），`ts` 强制纯实现。

## 5. 风险

| 风险 | 对策 |
| --- | --- |
| napi 跨平台 ABI/工具链维护成本 | 输入输出仅 JSON/bytes，最小 FFI 面；CI 矩阵覆盖 |
| Rust/TS 双实现漂移 | golden 契约测试 + 一致性 CI job；TS 实现长期保留为基准 |
| 预构建二进制供应链 | 平台包与主包同仓同版本发布；锁定 digest |
| 与既有 symbolization pipeline 设计（docs/plan/perf-p2-symbolization-pipeline-design.md）重叠 | 实施前合并两文档的实现边界，避免双轨 |
