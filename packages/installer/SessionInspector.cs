using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Management;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace Vexil.Installer
{
    internal sealed class WorkspaceSessionInfo
    {
        public string Workspace { get; set; }
        public int Pid { get; set; }
        public bool Busy { get; set; }
        public int PendingCount { get; set; }
        public int QueuedCount { get; set; }
        public List<string> ActiveAgents { get; set; } = new List<string>();
        public string Key { get; set; }
        public int Port { get; set; }

        public string FormatSummary()
        {
            var parts = new List<string>();
            if (ActiveAgents.Count > 0) parts.Add($"{ActiveAgents.Count} active agent(s): {string.Join(", ", ActiveAgents)}");
            if (PendingCount > 0) parts.Add($"{PendingCount} pending prompt(s)");
            if (QueuedCount > 0) parts.Add($"{QueuedCount} queued message(s)");
            return parts.Count > 0 ? string.Join(" · ", parts) : (Busy ? "starting/busy" : "idle");
        }
    }

    internal static class SessionInspector
    {
        private static readonly Regex Hex64Regex = new Regex("^[0-9a-f]{64}$", RegexOptions.Compiled);
        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 16 * 1024 * 1024 };

        public static string DefaultStorageDir()
        {
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            return Path.Combine(appData, "Code", "User", "globalStorage", "vexil.vexil-harness");
        }

        public static async Task<List<WorkspaceSessionInfo>> QuerySessionsAsync(
            string storageDir,
            CancellationToken ct)
        {
            var sessions = new List<WorkspaceSessionInfo>();
            var helpersDir = Path.Combine(storageDir, "helpers");
            if (!Directory.Exists(helpersDir)) return sessions;

            IEnumerable<string> dirs;
            try { dirs = Directory.EnumerateDirectories(helpersDir); }
            catch { return sessions; }

            var tasks = dirs.Select(dir => ProbeHelperDirAsync(dir, ct)).ToList();
            var probed = await Task.WhenAll(tasks).ConfigureAwait(false);
            foreach (var item in probed)
            {
                if (item != null) sessions.Add(item);
            }
            return sessions.OrderBy(s => s.Workspace, StringComparer.OrdinalIgnoreCase).ToList();
        }

        private static async Task<WorkspaceSessionInfo> ProbeHelperDirAsync(string helperDir, CancellationToken ct)
        {
            var keyPath = Path.Combine(helperDir, "key");
            var optionsPath = Path.Combine(helperDir, "options.json");
            if (!File.Exists(keyPath)) return null;

            string key;
            try { key = File.ReadAllText(keyPath, Encoding.UTF8).Trim(); }
            catch { return null; }
            if (!Hex64Regex.IsMatch(key)) return null;

            string fallbackWorkspace = null;
            if (File.Exists(optionsPath))
            {
                try
                {
                    var opt = Json.DeserializeObject(File.ReadAllText(optionsPath, Encoding.UTF8)) as Dictionary<string, object>;
                    if (opt != null && opt.TryGetValue("workspaceRoot", out var wsObj))
                    {
                        fallbackWorkspace = wsObj as string;
                    }
                }
                catch { }
            }

            var port = ComputePort(key);
            var health = await SendCommandAsync(port, key, "health", 2500, ct).ConfigureAwait(false);
            if (health == null || !health.TryGetValue("type", out var type) || !Equals(type, "health")) return null;

            var workspace = (health.TryGetValue("workspace", out var w) ? w as string : null) ?? fallbackWorkspace ?? helperDir;
            var pid = health.TryGetValue("pid", out var pObj) ? Convert.ToInt32(pObj) : 0;
            var busy = health.TryGetValue("busy", out var bObj) && Convert.ToBoolean(bObj);
            var pending = health.TryGetValue("pending", out var peObj) ? Convert.ToInt32(peObj) : 0;
            var queued = health.TryGetValue("queued", out var qObj) ? Convert.ToInt32(qObj) : 0;

            var agents = new List<string>();
            if (health.TryGetValue("agents", out var aObj) && aObj is object[] arr)
            {
                foreach (var entry in arr)
                {
                    if (entry is Dictionary<string, object> dict)
                    {
                        var role = dict.TryGetValue("role", out var r) ? r as string : "Agent";
                        var status = dict.TryGetValue("status", out var st) ? st as string : "";
                        agents.Add(string.IsNullOrEmpty(status) ? role : $"{role} ({status})");
                    }
                }
            }

            return new WorkspaceSessionInfo
            {
                Workspace = workspace,
                Pid = pid,
                Busy = busy,
                PendingCount = pending,
                QueuedCount = queued,
                ActiveAgents = agents,
                Key = key,
                Port = port,
            };
        }

        public static async Task<bool> RequestGracefulShutdownAsync(
            WorkspaceSessionInfo session,
            CancellationToken ct)
        {
            var resp = await SendCommandAsync(session.Port, session.Key, "shutdown", 4000, ct).ConfigureAwait(false);
            if (resp == null) return true;
            var type = resp.TryGetValue("type", out var t) ? t as string : null;
            return string.Equals(type, "stopping", StringComparison.Ordinal);
        }

        public static async Task<(bool Ready, int ActiveSubagents, bool OrchestratorBusy, int QueuedMessages, string Error)> RequestHandoffAsync(
            WorkspaceSessionInfo session,
            CancellationToken ct)
        {
            var resp = await SendCommandAsync(session.Port, session.Key, "prepare_handoff", 15000, ct).ConfigureAwait(false);
            if (resp == null)
            {
                return (false, 0, false, 0, "Helper did not respond to prepare_handoff (older version).");
            }
            var type = resp.TryGetValue("type", out var t) ? t as string : null;
            if (string.Equals(type, "handoff_ready", StringComparison.Ordinal))
            {
                var sub = resp.TryGetValue("activeSubagents", out var sObj) ? Convert.ToInt32(sObj) : 0;
                var orch = resp.TryGetValue("orchestratorBusy", out var oObj) && Convert.ToBoolean(oObj);
                var queued = resp.TryGetValue("queuedMessages", out var qObj) ? Convert.ToInt32(qObj) : 0;
                return (true, sub, orch, queued, null);
            }
            var err = resp.TryGetValue("error", out var eObj) ? eObj as string : "Unexpected handoff response.";
            return (false, 0, false, 0, err);
        }

        public static bool IsDesktopAppRunning()
        {
            try
            {
                var procs = Process.GetProcessesByName("Vexil");
                var any = procs.Length > 0;
                foreach (var p in procs) p.Dispose();
                return any;
            }
            catch
            {
                return false;
            }
        }

        public static async Task WaitForProcessesToExitAsync(IEnumerable<int> pids, int timeoutMs, CancellationToken ct)
        {
            var unique = pids.Where(p => p > 0).Distinct().ToList();
            var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
            while (DateTime.UtcNow < deadline && !ct.IsCancellationRequested)
            {
                var alive = false;
                foreach (var pid in unique)
                {
                    try
                    {
                        using (var p = Process.GetProcessById(pid))
                        {
                            if (!p.HasExited) alive = true;
                        }
                    }
                    catch { }
                }
                if (!alive) return;
                await Task.Delay(200, ct).ConfigureAwait(false);
            }
        }

        public static List<(int Pid, string Name, string CommandLine)> FindRunningVexilProcesses()
        {
            var found = new List<(int Pid, string Name, string CommandLine)>();
            try
            {
                using (var searcher = new ManagementObjectSearcher(
                    "SELECT ProcessId, Name, CommandLine FROM Win32_Process WHERE Name = 'VexilTray.exe' OR Name = 'Vexil.exe' OR Name = 'node.exe'"))
                using (var results = searcher.Get())
                {
                    foreach (ManagementObject obj in results)
                    {
                        var pid = Convert.ToInt32(obj["ProcessId"]);
                        var name = obj["Name"]?.ToString() ?? "";
                        var cmd = obj["CommandLine"]?.ToString() ?? "";
                        if (string.Equals(name, "VexilTray.exe", StringComparison.OrdinalIgnoreCase) ||
                            string.Equals(name, "Vexil.exe", StringComparison.OrdinalIgnoreCase))
                        {
                            found.Add((pid, name, cmd));
                        }
                        else if ((cmd.IndexOf("helper.js", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                  cmd.IndexOf("vexil-app.js", StringComparison.OrdinalIgnoreCase) >= 0) &&
                                 (cmd.IndexOf("vexil", StringComparison.OrdinalIgnoreCase) >= 0 ||
                                  cmd.IndexOf("drommedhar", StringComparison.OrdinalIgnoreCase) >= 0))
                        {
                            found.Add((pid, name, cmd));
                        }
                    }
                }
            }
            catch
            {
                foreach (var p in Process.GetProcessesByName("VexilTray"))
                {
                    try { found.Add((p.Id, "VexilTray.exe", "")); }
                    catch { }
                    finally { p.Dispose(); }
                }
            }
            return found;
        }

        public static void ForceKillVexilProcesses(Action<string> log)
        {
            var procs = FindRunningVexilProcesses();
            foreach (var (pid, name, _) in procs)
            {
                log?.Invoke($"Stopping {name} (PID {pid})…");
                try
                {
                    var psi = new ProcessStartInfo
                    {
                        FileName = "taskkill.exe",
                        Arguments = $"/T /F /PID {pid}",
                        UseShellExecute = false,
                        CreateNoWindow = true,
                    };
                    using (var tk = Process.Start(psi))
                    {
                        tk?.WaitForExit(5000);
                    }
                }
                catch
                {
                    try
                    {
                        using (var p = Process.GetProcessById(pid))
                        {
                            if (!p.HasExited) p.Kill();
                        }
                    }
                    catch { }
                }
            }
        }

        private static async Task<Dictionary<string, object>> SendCommandAsync(
            int port,
            string key,
            string commandType,
            int timeoutMs,
            CancellationToken ct)
        {
            try
            {
                using (var tcp = new TcpClient())
                {
                    var connectTask = tcp.ConnectAsync("127.0.0.1", port);
                    if (await Task.WhenAny(connectTask, Task.Delay(timeoutMs, ct)).ConfigureAwait(false) != connectTask)
                    {
                        return null;
                    }
                    await connectTask.ConfigureAwait(false);

                    using (var stream = tcp.GetStream())
                    using (var reader = new StreamReader(stream, new UTF8Encoding(false), false, 8192, true))
                    using (var writer = new StreamWriter(stream, new UTF8Encoding(false), 8192, true) { NewLine = "\n", AutoFlush = true })
                    {
                        var challengeLine = await ReadLineWithTimeoutAsync(reader, timeoutMs, ct).ConfigureAwait(false);
                        if (string.IsNullOrWhiteSpace(challengeLine)) return null;
                        var challengeObj = Json.DeserializeObject(challengeLine) as Dictionary<string, object>;
                        var challenge = challengeObj != null && challengeObj.TryGetValue("challenge", out var c) ? c as string : null;
                        if (challenge == null || !Hex64Regex.IsMatch(challenge)) return null;

                        var nonceBytes = new byte[32];
                        using (var rng = RandomNumberGenerator.Create()) rng.GetBytes(nonceBytes);
                        var nonce = ToLowerHex(nonceBytes);

                        var clientProof = ComputeProof(key, "client", challenge + nonce);
                        var expectedServerProof = ComputeProof(key, "server", challenge + nonce);

                        await writer.WriteLineAsync(Json.Serialize(new { nonce, proof = clientProof })).ConfigureAwait(false);

                        var serverLine = await ReadLineWithTimeoutAsync(reader, timeoutMs, ct).ConfigureAwait(false);
                        if (string.IsNullOrWhiteSpace(serverLine)) return null;
                        var serverObj = Json.DeserializeObject(serverLine) as Dictionary<string, object>;
                        var serverProof = serverObj != null && serverObj.TryGetValue("proof", out var sp) ? sp as string : null;
                        if (!FixedTimeEquals(serverProof, expectedServerProof)) return null;

                        await writer.WriteLineAsync(Json.Serialize(new { type = commandType })).ConfigureAwait(false);

                        // Helpers broadcast status changes while stopping agents for a handoff.
                        var timer = Stopwatch.StartNew();
                        while (timer.ElapsedMilliseconds < timeoutMs)
                        {
                            var remaining = timeoutMs - (int)timer.ElapsedMilliseconds;
                            var line = await ReadLineWithTimeoutAsync(reader, Math.Max(1, remaining), ct).ConfigureAwait(false);
                            if (string.IsNullOrWhiteSpace(line)) return null;
                            var reply = Json.DeserializeObject(line) as Dictionary<string, object>;
                            if (reply == null || !reply.TryGetValue("type", out var type)) return null;
                            if (!Equals(type, "status") && !Equals(type, "preference")) return reply;
                        }
                        return null;
                    }
                }
            }
            catch
            {
                return null;
            }
        }

        private static async Task<string> ReadLineWithTimeoutAsync(StreamReader reader, int timeoutMs, CancellationToken ct)
        {
            var readTask = reader.ReadLineAsync();
            var delayTask = Task.Delay(timeoutMs, ct);
            if (await Task.WhenAny(readTask, delayTask).ConfigureAwait(false) != readTask)
            {
                return null;
            }
            return await readTask.ConfigureAwait(false);
        }

        private static int ComputePort(string key)
        {
            var prefix = Convert.ToUInt32(key.Substring(0, 8), 16);
            return 20000 + (int)(prefix % 26000U);
        }

        private static string ComputeProof(string key, string role, string payload)
        {
            using (var hmac = new HMACSHA256(Encoding.UTF8.GetBytes(key)))
            {
                return ToLowerHex(hmac.ComputeHash(Encoding.UTF8.GetBytes($"vexil/1/{role}/{payload}")));
            }
        }

        private static string ToLowerHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (var b in bytes) sb.Append(b.ToString("x2"));
            return sb.ToString();
        }

        private static bool FixedTimeEquals(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            var diff = 0;
            for (var i = 0; i < a.Length; i++) diff |= a[i] ^ b[i];
            return diff == 0;
        }
    }
}
