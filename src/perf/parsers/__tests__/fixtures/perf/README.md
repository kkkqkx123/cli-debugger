# 真实 perf 数据 fixtures

这些文件由真实采样生成，用于覆盖 `native.annotate` / `native.perf.script` /
`native.perf.trace` 的解析与分发路径。

| 文件 | 来源 |
| --- | --- |
| `src/perf/parsers/__tests__/fixtures/perf/annotate-main.txt` | 真实 `perf annotate --stdio -l --symbol main`（hot_loop，105 samples） |
| `src/perf/parsers/__tests__/fixtures/perf/script-raw.txt` | 真实 `perf script` 输出中的前 20 个样本块 |
| `src/perf/parsers/__tests__/fixtures/perf/trace-sample.txt` | 沙箱无 tracefs，逐调用耗时取自真实 `strace -tt -T`，按 `perf trace` 行格式归一化 |
| `tests/e2e/fixtures/perf/perf-script.data` | 真实 `perf.data`（hot_loop，cycles:u），供离线 script e2e 回放 |

重新生成 annotate / script / data：

```bash
bash tests/e2e/fixtures/perf/collect-fixtures.sh
```

脚本要求 `gcc`、`perf` 与 `timeout`；生成的 `perf.data` 通过
`perf script -i` 回放，不依赖采样时的二进制路径（跨机器的栈帧会显示为
`[unknown]`，但样本与调用栈结构仍然有效）。trace fixture 需要带 tracefs 的
主机，无法在受限容器内重建。