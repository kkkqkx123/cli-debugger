/**
 * Registration-time helpers for the dap perf command group.
 *
 * Deliberately free of perf-domain imports: only pure commander helpers and
 * command metadata live here, so registering the perf command tree does not
 * pull the analyzer stack into every CLI startup. Heavy shared helpers stay
 * in ./shared.ts and load when a perf action actually runs.
 */

import type { Command } from "commander";

/** Target selection / output flags shared by perf subcommands */
export function targetFlags(command: Command): Command {
  return command
      .option("--pid <pid>", "Target process ID")
      .option("--port <port>", "Resolve target by listening port")
      .option("--name <pattern>", "Resolve target by process name (target selection only; use --app-name for the push application name)")
      .option("--endpoint <url>", "Direct endpoint URL (http(s)://host:port/debug/pprof, ws(s)://host:port, dotnet-monitor://host[:port])")
      .option("--jmx <url>", "Remote JVM endpoint: service:jmx:rmi:///jndi/rmi://host:port/jmxrmi (JFR streaming), jstatd://host[:port]/vmid (GC), or <vmid>@host[:port]")
      .option("--jmx-user <user>", "JMX role with readwrite access for JFR control (or DEBUGGER_PERF_JMX_USER)")
      .option("--jmx-password <password>", "JMX password (prefer DEBUGGER_PERF_JMX_PASSWORD or --jmx-password-file; CLI values are visible to other users)")
      .option("--jmx-password-file <path>", "Read the JMX password from a file (preferred over --jmx-password)")
      .option("--remote <endpoint>", "Remote endpoint (ssh://user@host[:port], service:jmx:rmi:///jndi/rmi://host:port/jmxrmi, jstatd://host[:port]/vmid, <vmid>@host[:port], dotnet-monitor://host[:port], ws(s)://host:port, http(s)://host:port/debug/pprof, or bare host for pprof)")
      .option("--session <id>", "Use a debug session as the perf target")
      .option("--timeout <ms>", "Command timeout in milliseconds")
      .option("--json", "Output in JSON format")
      .option("--output-file <path>", "Write the report to a file (alias: --output)")
      .option("--output <path>", "Write the report to a file")
      .option("--format <format>", "Output format: text, json, md, markdown or html")
      .option("--envelope", "Wrap the result in a versioned result envelope")
      .option("--yes", "Confirm destructive operations")
      .option("--allow-destructive", "Allow STW / dump operations")
      .option("--duration <ms>", "Sampling duration: 500ms, 5s, 2m or milliseconds")
      .option("--runtime <runtime>", "Runtime override: auto, rust, dotnet, ruby or php");
}
