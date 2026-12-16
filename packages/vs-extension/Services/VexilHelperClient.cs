using System;
using System.Diagnostics;
using System.IO;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace Vexil.VisualStudio.Services
{
    public sealed class VexilHelperClient : IDisposable
    {
        private static readonly Regex Hex64Regex = new Regex("^[0-9a-f]{64}$", RegexOptions.Compiled);

        private readonly string _bundleDir;
        private readonly string _storageDir;
        private readonly Action<JObject> _onEvent;
        private readonly Action<bool> _onDisconnected;
        private readonly ReentrantSemaphore _writeLock = ReentrantSemaphore.Create(
            1,
            ThreadHelper.JoinableTaskContext,
            ReentrantSemaphore.ReentrancyMode.NotRecognized);
        private readonly object _stateLock = new object();

        private string _workspaceRoot;
        private CancellationTokenSource _sessionCts;
        private TcpClient _client;
        private StreamWriter _writer;
        private bool _subscribed;
        private bool _stopped;
        private bool _disposed;
        private int _attempts;

        public VexilHelperClient(
            string bundleDir,
            string storageDir,
            Action<JObject> onEvent,
            Action<bool> onDisconnected)
        {
            _bundleDir = bundleDir ?? throw new ArgumentNullException(nameof(bundleDir));
            _storageDir = storageDir ?? throw new ArgumentNullException(nameof(storageDir));
            _onEvent = onEvent ?? throw new ArgumentNullException(nameof(onEvent));
            _onDisconnected = onDisconnected ?? throw new ArgumentNullException(nameof(onDisconnected));
        }

        public string WorkspaceRoot => _workspaceRoot;
        public string StorageDir => _storageDir;
        public bool IsConnected => _client?.Connected == true && _writer != null;

        public static string DefaultStorageDir()
        {
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            return Path.Combine(appData, "Code", "User", "globalStorage", "vexil.vexil-harness");
        }

        public void SetWorkspace(string workspaceRoot)
        {
            if (_disposed) return;
            var normalized = string.IsNullOrWhiteSpace(workspaceRoot)
                ? null
                : Path.GetFullPath(workspaceRoot);

            lock (_stateLock)
            {
                if (string.Equals(_workspaceRoot, normalized, StringComparison.OrdinalIgnoreCase))
                {
                    if (_sessionCts == null && normalized != null)
                    {
                        StartLoopLocked();
                    }
                    return;
                }

                _workspaceRoot = normalized;
                _stopped = false;
                _attempts = 0;
                StopCurrentLoopLocked();

                if (_workspaceRoot != null)
                {
                    StartLoopLocked();
                }
            }
        }

        public void Start()
        {
            if (_disposed) return;
            lock (_stateLock)
            {
                _stopped = false;
                _attempts = 0;
                if (_workspaceRoot != null && !IsConnected)
                {
                    StopCurrentLoopLocked();
                    StartLoopLocked();
                }
            }
        }

        public void SetSubscribed(bool enabled)
        {
            lock (_stateLock)
            {
                _subscribed = enabled;
                if (enabled && _stopped && _workspaceRoot != null)
                {
                    _stopped = false;
                    _attempts = 0;
                    StopCurrentLoopLocked();
                    StartLoopLocked();
                    return;
                }
            }

            if (IsConnected)
            {
                _ = SendRawAsync(new JObject
                {
                    ["type"] = "subscribe",
                    ["enabled"] = enabled,
                });
            }
        }

        public async Task SendAsync(JObject message)
        {
            if (!IsConnected)
            {
                var type = message["type"]?.Value<string>();
                if (string.Equals(type, "ready", StringComparison.Ordinal))
                {
                    SetSubscribed(true);
                    return;
                }
                throw new InvalidOperationException("Vexil helper is disconnected. Retry after reconnecting.");
            }
            await SendRawAsync(message).ConfigureAwait(false);
        }

        private void StartLoopLocked()
        {
            _sessionCts = new CancellationTokenSource();
            var token = _sessionCts.Token;
            var targetWorkspace = _workspaceRoot;
            _ = Task.Run(() => ConnectionLoopAsync(targetWorkspace, token), token);
        }

        private void StopCurrentLoopLocked()
        {
            try { _sessionCts?.Cancel(); } catch { }
            try { _sessionCts?.Dispose(); } catch { }
            _sessionCts = null;
            CloseSocketLocked();
        }

        private void CloseSocketLocked()
        {
            try { _writer?.Dispose(); } catch { }
            try { _client?.Close(); } catch { }
            _writer = null;
            _client = null;
        }

        private async Task ConnectionLoopAsync(string workspaceRoot, CancellationToken token)
        {
            while (!token.IsCancellationRequested && !_disposed)
            {
                try
                {
                    var key = ReadWorkspaceKey(workspaceRoot);
                    if (key == null)
                    {
                        if (_stopped)
                        {
                            await Task.Delay(5000, token).ConfigureAwait(false);
                            continue;
                        }
                        await LaunchHelperViaCliAsync(workspaceRoot, token).ConfigureAwait(false);
                        key = ReadWorkspaceKey(workspaceRoot);
                        if (key == null)
                        {
                            throw new IOException("Vexil helper key was not created. Ensure Node.js 20+ is on PATH.");
                        }
                    }

                    var port = ComputePort(key);
                    var tcp = new TcpClient();
                    try
                    {
                        await ConnectWithTimeoutAsync(tcp, "127.0.0.1", port, 5000, token).ConfigureAwait(false);
                    }
                    catch (SocketException)
                    {
                        tcp.Dispose();
                        if (!_stopped && _attempts % 6 == 0)
                        {
                            await LaunchHelperViaCliAsync(workspaceRoot, token).ConfigureAwait(false);
                            // Re-read key in case it was freshly initialized
                            key = ReadWorkspaceKey(workspaceRoot) ?? key;
                            port = ComputePort(key);
                            tcp = new TcpClient();
                            await ConnectWithTimeoutAsync(tcp, "127.0.0.1", port, 5000, token).ConfigureAwait(false);
                        }
                        else
                        {
                            throw;
                        }
                    }

                    using (tcp)
                    using (var stream = tcp.GetStream())
                    using (var reader = new StreamReader(stream, new UTF8Encoding(false), false, 65536, leaveOpen: true))
                    using (var writer = new StreamWriter(stream, new UTF8Encoding(false), 65536, leaveOpen: true) { NewLine = "\n", AutoFlush = true })
                    {
                        await AuthenticateAsync(reader, writer, key, token).ConfigureAwait(false);

                        bool subNow;
                        lock (_stateLock)
                        {
                            _client = tcp;
                            _writer = writer;
                            _stopped = false;
                            _attempts = 0;
                            subNow = _subscribed;
                        }

                        await SendRawAsync(new JObject
                        {
                            ["type"] = "subscribe",
                            ["enabled"] = subNow,
                        }).ConfigureAwait(false);

                        while (!token.IsCancellationRequested && tcp.Connected)
                        {
                            var line = await ReadLineWithCancelAsync(reader, token).ConfigureAwait(false);
                            if (line == null) break;
                            if (string.IsNullOrWhiteSpace(line)) continue;

                            JObject frame;
                            try
                            {
                                frame = JObject.Parse(line);
                            }
                            catch
                            {
                                continue;
                            }

                            var type = frame["type"]?.Value<string>();
                            if (string.Equals(type, "stopping", StringComparison.Ordinal))
                            {
                                lock (_stateLock) { _stopped = true; }
                                _onEvent(new JObject
                                {
                                    ["type"] = "toast",
                                    ["level"] = "info",
                                    ["message"] = "Helper stopped. Run Extensions → Vexil → Start / Reconnect Helper to restart it.",
                                });
                            }
                            else if (!string.Equals(type, "health", StringComparison.Ordinal))
                            {
                                _onEvent(frame);
                            }
                        }
                    }

                    bool stoppedNow;
                    lock (_stateLock)
                    {
                        CloseSocketLocked();
                        stoppedNow = _stopped;
                    }
                    if (!token.IsCancellationRequested && !_disposed)
                    {
                        _onDisconnected(stoppedNow);
                    }
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    lock (_stateLock) { CloseSocketLocked(); }
                    _attempts++;
                    if (_attempts == 5)
                    {
                        _onDisconnected(_stopped);
                        _onEvent(new JObject
                        {
                            ["type"] = "toast",
                            ["level"] = "error",
                            ["message"] = $"Vexil helper connection failed: {ex.Message}",
                        });
                    }
                }

                if (token.IsCancellationRequested || _disposed) break;
                var delayMs = _stopped
                    ? 5000
                    : Math.Min(5000, 200 * (1 << Math.Min(5, Math.Max(0, _attempts - 1))));
                try
                {
                    await Task.Delay(delayMs, token).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
            }
        }

        private async Task SendRawAsync(JObject payload)
        {
            var json = payload.ToString(Formatting.None);
            await _writeLock.ExecuteAsync(async () =>
            {
                var writer = _writer;
                if (writer != null)
                {
                    await writer.WriteLineAsync(json).ConfigureAwait(false);
                }
            }).ConfigureAwait(false);
        }

        private string ReadWorkspaceKey(string workspaceRoot)
        {
            var resolved = Path.GetFullPath(workspaceRoot).ToLowerInvariant();
            string hash;
            using (var sha = SHA256.Create())
            {
                var bytes = sha.ComputeHash(Encoding.UTF8.GetBytes(resolved));
                hash = ToLowerHex(bytes);
            }
            var keyPath = Path.Combine(_storageDir, "helpers", hash, "key");
            if (!File.Exists(keyPath)) return null;
            var key = File.ReadAllText(keyPath, Encoding.UTF8).Trim();
            return Hex64Regex.IsMatch(key) ? key : null;
        }

        private static int ComputePort(string key)
        {
            var prefix = Convert.ToUInt32(key.Substring(0, 8), 16);
            return 20000 + (int)(prefix % 26000U);
        }

        private static async Task AuthenticateAsync(
            StreamReader reader,
            StreamWriter writer,
            string key,
            CancellationToken token)
        {
            var challengeLine = await ReadLineWithTimeoutAsync(reader, 5000, token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(challengeLine))
            {
                throw new IOException("Helper closed connection during challenge handshake.");
            }
            var challengeObj = JObject.Parse(challengeLine);
            var challenge = challengeObj["challenge"]?.Value<string>() ?? "";
            if (!Hex64Regex.IsMatch(challenge))
            {
                throw new InvalidOperationException("Invalid Vexil helper challenge.");
            }

            var nonceBytes = new byte[32];
            using (var rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(nonceBytes);
            }
            var nonce = ToLowerHex(nonceBytes);
            var clientProof = ComputeProof(key, "client", challenge + nonce);
            var expectedServerProof = ComputeProof(key, "server", challenge + nonce);

            var reply = new JObject
            {
                ["nonce"] = nonce,
                ["proof"] = clientProof,
            }.ToString(Formatting.None);
            await writer.WriteLineAsync(reply).ConfigureAwait(false);

            var serverLine = await ReadLineWithTimeoutAsync(reader, 5000, token).ConfigureAwait(false);
            if (string.IsNullOrWhiteSpace(serverLine))
            {
                throw new IOException("Helper closed connection before server proof.");
            }
            var serverObj = JObject.Parse(serverLine);
            var serverProof = serverObj["proof"]?.Value<string>() ?? "";
            if (!FixedTimeEqualsAscii(serverProof, expectedServerProof))
            {
                throw new UnauthorizedAccessException("Vexil helper server authentication failed.");
            }
        }

        private async Task LaunchHelperViaCliAsync(string workspaceRoot, CancellationToken token)
        {
            var vexilJs = Path.Combine(_bundleDir, "vexil.js");
            if (!File.Exists(vexilJs))
            {
                throw new FileNotFoundException($"Bundled vexil.js not found at {vexilJs}");
            }

            var nodeExe = ResolveNodeBinary();
            var psi = new ProcessStartInfo
            {
                FileName = nodeExe,
                Arguments = $"\"{vexilJs}\" start \"{workspaceRoot}\" \"{_storageDir}\"",
                WorkingDirectory = _bundleDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };

            using (var proc = Process.Start(psi))
            {
                if (proc == null)
                {
                    throw new InvalidOperationException("Failed to start Node.js for Vexil helper.");
                }

                var stdOutTask = proc.StandardOutput.ReadToEndAsync();
                var stdErrTask = proc.StandardError.ReadToEndAsync();

                var exitTask = Task.Run(() => proc.WaitForExit(15000), token);
                var exited = await exitTask.ConfigureAwait(false);
                if (!exited)
                {
                    try { proc.Kill(); } catch { }
                    throw new TimeoutException("Timed out starting Vexil helper via vexil.js.");
                }

                var stderr = (await stdErrTask.ConfigureAwait(false)).Trim();
                _ = await stdOutTask.ConfigureAwait(false);
                if (proc.ExitCode != 0)
                {
                    throw new InvalidOperationException(
                        string.IsNullOrEmpty(stderr)
                            ? $"Vexil helper exited with code {proc.ExitCode}"
                            : stderr);
                }
            }
        }

        private static string ResolveNodeBinary()
        {
            var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    var candidate = Path.Combine(dir.Trim(), "node.exe");
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }

            var programFilesNode = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                "nodejs",
                "node.exe");
            if (File.Exists(programFilesNode)) return programFilesNode;

            return "node";
        }

        private static string ComputeProof(string key, string role, string payload)
        {
            var keyBytes = Encoding.UTF8.GetBytes(key);
            var dataBytes = Encoding.UTF8.GetBytes($"vexil/1/{role}/{payload}");
            using (var hmac = new HMACSHA256(keyBytes))
            {
                return ToLowerHex(hmac.ComputeHash(dataBytes));
            }
        }

        private static string ToLowerHex(byte[] bytes)
        {
            var sb = new StringBuilder(bytes.Length * 2);
            foreach (var b in bytes)
            {
                sb.Append(b.ToString("x2"));
            }
            return sb.ToString();
        }

        private static bool FixedTimeEqualsAscii(string a, string b)
        {
            if (a == null || b == null || a.Length != b.Length) return false;
            var diff = 0;
            for (var i = 0; i < a.Length; i++)
            {
                diff |= a[i] ^ b[i];
            }
            return diff == 0;
        }

        private static async Task ConnectWithTimeoutAsync(
            TcpClient client,
            string host,
            int port,
            int timeoutMs,
            CancellationToken token)
        {
            var connectTask = client.ConnectAsync(host, port);
            var delayTask = Task.Delay(timeoutMs, token);
            var completed = await Task.WhenAny(connectTask, delayTask).ConfigureAwait(false);
            if (completed != connectTask)
            {
                client.Close();
                token.ThrowIfCancellationRequested();
                throw new TimeoutException("Timed out connecting to Vexil helper.");
            }
            await connectTask.ConfigureAwait(false);
        }

        private static async Task<string> ReadLineWithTimeoutAsync(
            StreamReader reader,
            int timeoutMs,
            CancellationToken token)
        {
            var readTask = reader.ReadLineAsync();
            var delayTask = Task.Delay(timeoutMs, token);
            var completed = await Task.WhenAny(readTask, delayTask).ConfigureAwait(false);
            if (completed != readTask)
            {
                token.ThrowIfCancellationRequested();
                throw new TimeoutException("Timed out waiting for Vexil helper handshake.");
            }
            return await readTask.ConfigureAwait(false);
        }

        private static async Task<string> ReadLineWithCancelAsync(StreamReader reader, CancellationToken token)
        {
            var tcs = new TaskCompletionSource<bool>();
            using (token.Register(() => tcs.TrySetResult(true)))
            {
                var readTask = reader.ReadLineAsync();
                var completed = await Task.WhenAny(readTask, tcs.Task).ConfigureAwait(false);
                if (completed == tcs.Task)
                {
                    token.ThrowIfCancellationRequested();
                }
                return await readTask.ConfigureAwait(false);
            }
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            lock (_stateLock)
            {
                StopCurrentLoopLocked();
            }
            _writeLock.Dispose();
        }
    }
}
