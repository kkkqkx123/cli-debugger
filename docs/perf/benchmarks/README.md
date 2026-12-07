# perf 基准与优化记录

本目录存放 perf 域性能基线的测量数据与已完成优化的修改记录。

## 文件索引

- `baseline-2026-12-07.md`：TS 版热点基线（初测 + 两轮优化后复测，含运行环境与结论）。
- `extended-2026-12-07.md`：剩余环节基线（大 JSON 解析、HTML 渲染、行解析器、持久化，含运行环境与结论）。
- `changes-2026-12-07.md`：已完成的修改清单（bench 套件与各文件优化内容、行为等价说明、验证结果）。

## 运行方法

```sh
npm run bench:perf
```

即 `vitest bench src/perf/__benchmarks__ --run`。工作负载由 `src/perf/__benchmarks__/fixtures.ts` 以固定种子生成，默认覆盖 10⁴ 与 10⁵ 行规模；`PERF_BENCH_LARGE=1 npm run bench:perf` 追加 10⁶ 行折叠解析用例。全部用例零外部进程依赖。

## 约束

- 只记录同一机器同一 Node 版本下的相对耗时与吞吐，不做跨机器绝对值对比。
- 对比时同时看均值与 RME；单次均值对比无效（本机 WSL 环境存在跨轮噪声，详见基线文件）。
