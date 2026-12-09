# perf 基准与优化记录

本目录保留基准运行方法与历史快照索引。2026-12-07 的三轮基线快照已移至
[archive/old-benchmarks/](../archive/old-benchmarks/)，仅用于追溯当时结论。

## 历史快照

- [S0 基线：TS 版 perf 热点耗时](./baseline-2026-12-07.md)
- [S1 基线：剩余 perf 热点耗时](./extended-2026-12-07.md)
- [已完成的修改（2026-12-07）](./changes-2026-12-07.md)

## 运行方法

```sh
npm run bench:perf
```

即 `vitest bench src/perf/__benchmarks__ --run`。工作负载由
`src/perf/__benchmarks__/fixtures.ts` 以固定种子生成，默认覆盖 10⁴ 与 10⁵ 行规模；
`PERF_BENCH_LARGE=1 npm run bench:perf` 追加 10⁶ 行折叠解析用例。全部用例零外部进程依赖。

## 约束

- 只记录同一机器同一 Node 版本下的相对耗时与吞吐，不做跨机器绝对值对比。
- 对比时同时看均值与 RME；单次均值对比无效（本机 WSL 环境存在跨轮噪声，详见基线文件）。