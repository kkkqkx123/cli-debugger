/**
 * Embedded JMX/JFR helper (single-file Java program)
 *
 * The helper reuses the JDK's own JMX/RMI stack instead of hand-rolling
 * JRMP in Node: connection, stub redirect, DGC leases and TabularData
 * conversion stay inside verified JDK code. Node spawns one short-lived
 * helper per operation (stateless, no long leases), passes secrets only
 * through the environment and parses the single JSON line on stdout.
 *
 * Spike note (T0, JDK 21): openStream on a RUNNING recording fails with
 * "Recording must be stopped before it can be read". Live capture uses
 * cloneRecording(id, true) to obtain a STOPPED clone, then
 * openStream(cloneId, {}) and repeated readStream until null/empty.
 * cloneRecording(id, false) stays RUNNING and is not readable.
 * readStream returns ~50000 byte chunks. Recording options default to
 * {duration=0, disk=true}; openStream option keys are empty in practice.
 */

export const JMX_JFR_HELPER_CLASS = "JmxJfrStreamer";

/** Single-file Java source executed with `java JmxJfrStreamer.java ...` */
export const JMX_JFR_HELPER_SOURCE = `import javax.management.*;
import javax.management.remote.*;
import jdk.management.jfr.*;
import java.io.*;
import java.nio.file.*;
import java.util.*;

public class JmxJfrStreamer {
  static Map<String, String> args(String[] argv) {
    Map<String, String> m = new HashMap<>();
    for (int i = 0; i < argv.length; i++) {
      String k = argv[i];
      if (k.startsWith("--") && i + 1 < argv.length && !argv[i + 1].startsWith("--")) {
        m.put(k.substring(2), argv[i + 1]);
        i++;
      } else if (k.startsWith("--")) {
        m.put(k.substring(2), "true");
      }
    }
    return m;
  }

  static String json(String s) {
    if (s == null) return "null";
    return "\\"" + s.replace("\\\\", "\\\\\\\\").replace("\\"", "\\\\\\"").replace("\\n", "\\\\n").replace("\\r", "\\\\r").replace("\\t", "\\\\t") + "\\"";
  }

  static void fail(String code, String message) {
    System.out.println("{\\"error\\":" + json(code) + ",\\"message\\":" + json(message) + "}");
    System.exit(2);
  }

  static JMXConnector connect(String url) throws Exception {
    Map<String, Object> env = new HashMap<>();
    String user = System.getenv("JMX_JFR_USER");
    String password = System.getenv("JMX_JFR_PASSWORD");
    if (user == null || user.isEmpty()) user = System.getenv("DEBUGGER_PERF_JMX_USER");
    if (password == null || password.isEmpty()) password = System.getenv("DEBUGGER_PERF_JMX_PASSWORD");
    if (user != null && !user.isEmpty()) {
      env.put("jmx.remote.credentials", new String[]{user, password == null ? "" : password});
    }
    return JMXConnectorFactory.connect(new JMXServiceURL(url), env);
  }

  static FlightRecorderMXBean proxy(MBeanServerConnection mbsc) throws Exception {
    ObjectName name = new ObjectName("jdk.management.jfr:type=FlightRecorder");
    if (!mbsc.isRegistered(name)) {
      throw new IllegalStateException("JMX_JFR_UNSUPPORTED:FlightRecorder MXBean not registered (needs JDK 14+)");
    }
    return JMX.newMXBeanProxy(mbsc, name, FlightRecorderMXBean.class);
  }

  public static void main(String[] argv) throws Exception {
    if (argv.length == 0) fail("JMX_JFR_USAGE", "usage: probe|start|dump|stop");
    String command = argv[0];
    Map<String, String> o = args(Arrays.copyOfRange(argv, 1, argv.length));
    String url = o.getOrDefault("url", "");
    if (url.isEmpty()) fail("JMX_JFR_USAGE", "missing --url");
    try {
      switch (command) {
        case "probe": doProbe(url); break;
        case "start": doStart(url, o); break;
        case "dump": doDump(url, o); break;
        case "stop": doStop(url, o); break;
        default: fail("JMX_JFR_USAGE", "unknown command " + command);
      }
    } catch (SecurityException e) {
      fail("JMX_JFR_AUTH_FAILED", "authentication failed: " + e.getMessage());
    } catch (IllegalStateException e) {
      String m = String.valueOf(e.getMessage());
      if (m.contains("JMX_JFR_UNSUPPORTED")) fail("JMX_JFR_UNSUPPORTED", m);
      fail("JMX_JFR_FAILED", m);
    } catch (java.io.IOException e) {
      String m = String.valueOf(e.getMessage());
      if (m.contains("Failed to retrieve RMIServer stub") || m.contains("Connection refused") || m.contains("No such host") || m.contains("Connection timed out")) {
        fail("JMX_JFR_UNREACHABLE", m);
      }
      fail("JMX_JFR_FAILED", m);
    } catch (Exception e) {
      String m = String.valueOf(e.getMessage());
      if (m.contains("Failed to retrieve RMIServer stub") || m.contains("Connection refused") || m.contains("No such host")) {
        fail("JMX_JFR_UNREACHABLE", m);
      }
      if (m.contains("authenticate") || m.contains("credentials") || m.contains("Access denied")) {
        fail("JMX_JFR_AUTH_FAILED", m);
      }
      fail("JMX_JFR_FAILED", e.getClass().getName() + ": " + m);
    }
  }

  static void doProbe(String url) throws Exception {
    JMXConnector c = connect(url);
    try {
      MBeanServerConnection mbsc = c.getMBeanServerConnection();
      FlightRecorderMXBean fr = proxy(mbsc);
      int configs = fr.getConfigurations().size();
      int recordings = fr.getRecordings().size();
      String javaVersion = System.getProperty("java.version", "unknown");
      System.out.println("{\\"flightRecorder\\":true,\\"configurations\\":" + configs + ",\\"recordings\\":" + recordings + ",\\"javaVersion\\":" + json(javaVersion) + "}");
    } finally {
      try { c.close(); } catch (Exception ignored) {}
    }
  }

  static void doStart(String url, Map<String, String> o) throws Exception {
    String settings = o.getOrDefault("settings", "profile");
    String name = o.getOrDefault("name", "perf-" + System.currentTimeMillis());
    JMXConnector c = connect(url);
    try {
      FlightRecorderMXBean fr = proxy(c.getMBeanServerConnection());
      long id = fr.newRecording();
      try {
        fr.setPredefinedConfiguration(id, settings);
      } catch (IllegalArgumentException e) {
        try { fr.closeRecording(id); } catch (Exception ignored) {}
        throw new IllegalStateException("JMX_JFR_UNSUPPORTED:unknown predefined configuration " + settings);
      }
      fr.startRecording(id);
      System.out.println("{\\"recordingId\\":" + id + ",\\"name\\":" + json(name) + "}");
    } finally {
      try { c.close(); } catch (Exception ignored) {}
    }
  }

  static void doDump(String url, Map<String, String> o) throws Exception {
    long recordingId = Long.parseLong(o.getOrDefault("recordingId", "0"));
    String output = o.getOrDefault("output", "");
    long maxBytes = Long.parseLong(o.getOrDefault("maxBytes", String.valueOf(16 * 1024 * 1024)));
    if (recordingId <= 0) fail("JMX_JFR_USAGE", "missing --recordingId");
    if (output.isEmpty()) fail("JMX_JFR_USAGE", "missing --output");
    JMXConnector c = connect(url);
    try {
      FlightRecorderMXBean fr = proxy(c.getMBeanServerConnection());
      long cloneId = fr.cloneRecording(recordingId, true);
      long streamId = -1;
      try {
        streamId = fr.openStream(cloneId, new HashMap<String, String>());
        OutputStream out = Files.newOutputStream(Paths.get(output));
        try {
          long total = 0;
          boolean truncated = false;
          while (true) {
            byte[] chunk = fr.readStream(streamId);
            if (chunk == null || chunk.length == 0) break;
            if (total + chunk.length > maxBytes) {
              long keep = maxBytes - total;
              if (keep > 0) out.write(chunk, 0, (int) keep);
              total = maxBytes;
              truncated = true;
              break;
            }
            out.write(chunk);
            total += chunk.length;
          }
          out.flush();
          System.out.println("{\\"file\\":" + json(output) + ",\\"bytes\\":" + total + ",\\"truncated\\":" + truncated + ",\\"cloneId\\":" + cloneId + "}");
        } finally {
          try { out.close(); } catch (Exception ignored) {}
        }
        try { fr.closeStream(streamId); } catch (Exception ignored) {}
      } finally {
        try { fr.closeRecording(cloneId); } catch (Exception ignored) {}
      }
    } finally {
      try { c.close(); } catch (Exception ignored) {}
    }
  }

  static void doStop(String url, Map<String, String> o) throws Exception {
    long recordingId = Long.parseLong(o.getOrDefault("recordingId", "0"));
    if (recordingId <= 0) fail("JMX_JFR_USAGE", "missing --recordingId");
    JMXConnector c = connect(url);
    try {
      FlightRecorderMXBean fr = proxy(c.getMBeanServerConnection());
      boolean stopped = false;
      try { stopped = fr.stopRecording(recordingId); } catch (Exception ignored) {}
      try { fr.closeRecording(recordingId); } catch (Exception ignored) {}
      System.out.println("{\\"stopped\\":" + stopped + "}");
    } finally {
      try { c.close(); } catch (Exception ignored) {}
    }
  }
}
`;
