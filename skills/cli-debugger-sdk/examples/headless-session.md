# Headless session example

One managed launch from breakpoint to output drain and terminate. Copy and adapt; every call below exists on `Debugger`.

```typescript
import { Debugger } from "cli-debugger";

const dbg = await Debugger.launch({ program: "app.py", args: ["--input", "data.json"] });

await dbg.breakpoint("app.py:42", { condition: "i > 5", hitCount: 1 });
const stop = await dbg.waitForStop({ timeout: 30_000 });
if (stop) {
  const detail = await dbg.inspect("payload", { depth: 2 });
  console.log(stop.type, stop.location, detail?.children?.length ?? 0);
}

for (const line of dbg.output()) {
  console.log(`${line.stream}: ${line.text}`);
}

await dbg.terminate();
```

Daemon-hosted variant, for sessions that outlive the process:

```typescript
import { Debugger, resolveDebugConfig } from "cli-debugger";

const dbg = await Debugger.connectViaDaemon(await resolveDebugConfig({ port: 5005 }));
dbg.on("breakpoint", (e) => console.log(e.location));
await dbg.disconnect({ keepSession: true });
```

Rules the code above relies on: `launch` and `attach` require an explicit target and never read config files; bare `connect` resolves files plus environment automatically; explicit arguments are never implicitly merged with them. The package is ESM-only, so CommonJS consumers use dynamic `import()`.
