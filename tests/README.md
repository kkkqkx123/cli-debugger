# 测试文档

## 测试结构

```
src/**/__tests__/          # 单元测试，与被测模块同目录
tests/e2e/                 # 端到端测试：真实语言运行时与调试适配器
tests/daemon-e2e/          # 守护进程端到端测试：构建后通过 IPC 驱动
```

单元测试使用 Vitest，就近放置。每个协议实现的测试位于其协议目录下（如 `src/protocol/jdwp/__tests__/`）。SDK、daemon、perf、config 和 CLI 的单元测试同样放在对应模块的 `__tests__/` 目录。

## 运行测试

```bash
npm test                  # 仅单元测试（确定性，不依赖外部工具链）
npm run test:unit         # 同上
npm run test:watch        # 监听 src 单元测试
npm run test:coverage     # 单元测试覆盖率

npm run test:e2e          # 端到端测试（需要 JDK / Go / Python / Node 等工具链）
npm run test:daemon-e2e   # 先构建，再跑 daemon 端到端测试
```

E2E 测试所需的语言工具链由 `tests/e2e/fixtures/launch.ts` 和 `tests/e2e/fixtures/language-toolchain.ts` 探测；缺少工具链的场景会跳过。

## 测试约定

- 单元测试 mock 网络与子进程，不访问真实远程调试端。
- E2E 测试使用 `tests/e2e/fixtures/` 下的真实程序，验证完整连接、断点、单步和变量检查流程。
- Daemon E2E 测试使用构建产物 `dist/`，验证持久会话、事件缓冲和 IPC 命令语义。
- 使用 Vitest 的 `describe` / `it` / `expect` 结构。
- 新增模块时，优先在模块目录下创建 `__tests__/<module>.test.ts`，而不是把测试集中到 `tests/`。
