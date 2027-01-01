using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Xml;
using Microsoft.Win32;

namespace Vexil.Installer
{
    internal enum BusyResolutionStrategy
    {
        Abort,
        HotHandoff,
        WaitUntilIdle,
        Force,
    }

    internal sealed class DetectedEnvironment
    {
        public string NodePath { get; set; }
        public string ServiceInstalledVersion { get; set; }
        public string VsCodeCliPath { get; set; }
        public string VsCodeInstalledVersion { get; set; }

        public string Vs2026InstallerPath { get; set; }
        public List<string> Vs2026Editions { get; set; } = new List<string>();
        public string Vs2026InstalledVersion { get; set; }

        public string Vs2022InstallerPath { get; set; }
        public List<string> Vs2022Editions { get; set; } = new List<string>();
        public string Vs2022InstalledVersion { get; set; }

        public bool HasHelperPayload { get; set; }
        public bool HasVsCodePayload { get; set; }
        public bool HasVs2026Payload { get; set; }
        public bool HasVs2022Payload { get; set; }
    }

    internal sealed class InstallPlan
    {
        public bool InstallService { get; set; } = true;
        public bool InstallVsCode { get; set; } = true;
        public bool InstallVs2026 { get; set; } = true;
        public bool InstallVs2022 { get; set; } = true;
        public bool CreateStartMenuShortcut { get; set; } = true;
        public bool StartOnSignIn { get; set; }
        public bool LaunchTrayAfterInstall { get; set; }
    }

    internal sealed class InstallProgress
    {
        public int Percent { get; set; }
        public string Status { get; set; }
        public bool IsWaitingForIdle { get; set; }
    }

    internal sealed class InstallResult
    {
        public bool Succeeded { get; set; }
        public bool Cancelled { get; set; }
        public string Summary { get; set; }
        public List<string> Warnings { get; set; } = new List<string>();
    }

    internal sealed class InstallerEngine
    {
        private const string VsCodeExtensionId = "vexil.vexil-harness";
        private const string VsExtensionId = "Vexil.VisualStudio.8b4c9e21-5f3a-4d8e-b712-9a6e4c01d52f";

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };

        public string InstallDir { get; }
        public string StorageDir { get; }

        public InstallerEngine(string installDir, string storageDir)
        {
            InstallDir = Path.GetFullPath(installDir);
            StorageDir = Path.GetFullPath(storageDir);
        }

        public DetectedEnvironment DetectEnvironment()
        {
            var asm = Assembly.GetExecutingAssembly();
            var resources = new HashSet<string>(asm.GetManifestResourceNames(), StringComparer.Ordinal);

            var env = new DetectedEnvironment
            {
                NodePath = ResolveExecutable("node.exe", new[]
                {
                    Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe"),
                }),
                ServiceInstalledVersion = ReadServiceInstalledVersion(),
                VsCodeCliPath = ResolveVsCodeCli(),
                HasHelperPayload = resources.Contains("Vexil.Payload.helper.zip"),
                HasVsCodePayload = resources.Contains("Vexil.Payload.vscode.vsix"),
                HasVs2026Payload = resources.Contains("Vexil.Payload.vs2026.vsix"),
                HasVs2022Payload = resources.Contains("Vexil.Payload.vs2022.vsix"),
            };

            if (env.VsCodeCliPath != null)
            {
                env.VsCodeInstalledVersion = QueryVsCodeExtensionVersion(env.VsCodeCliPath);
            }

            DetectVisualStudio(env);
            return env;
        }

        public async Task<InstallResult> ExecuteAsync(
            InstallPlan plan,
            Func<List<WorkspaceSessionInfo>, CancellationToken, Task<BusyResolutionStrategy>> resolveBusyAsync,
            Action<string> log,
            Action<InstallProgress> progress,
            CancellationToken ct,
            Func<bool> isForceRequested = null,
            bool handoffMode = false)
        {
            var warnings = new List<string>();
            var env = DetectEnvironment();

            void Report(int pct, string status, bool waiting = false)
            {
                progress?.Invoke(new InstallProgress { Percent = pct, Status = status, IsWaitingForIdle = waiting });
            }

            Report(5, "Inspecting running Vexil sessions…");
            log($"Vexil Installer v{PayloadMeta.Version}");

            var sessions = await SessionInspector.QuerySessionsAsync(StorageDir, ct).ConfigureAwait(false);
            var workspacesToRestart = sessions
                .Select(s => s.Workspace)
                .Where(w => !string.IsNullOrWhiteSpace(w) && Directory.Exists(w))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();

            var busySessions = sessions.Where(s => s.Busy).ToList();
            var forceMode = false;
            var wasDesktopAppRunning = SessionInspector.IsDesktopAppRunning();

            if (busySessions.Count > 0)
            {
                log($"Detected {busySessions.Count} busy Vexil workspace(s):");
                foreach (var b in busySessions)
                {
                    log($"  • {b.Workspace} — {b.FormatSummary()}");
                }

                var strategy = await resolveBusyAsync(busySessions, ct).ConfigureAwait(false);
                if (strategy == BusyResolutionStrategy.Abort)
                {
                    log("Installation cancelled by user.");
                    return new InstallResult { Succeeded = false, Cancelled = true, Summary = "Cancelled while workspaces were busy." };
                }

                if (strategy == BusyResolutionStrategy.HotHandoff)
                {
                    handoffMode = true;
                }
                else if (strategy == BusyResolutionStrategy.Force)
                {
                    forceMode = true;
                }
                else if (strategy == BusyResolutionStrategy.WaitUntilIdle)
                {
                    log("Waiting for all active Vexil sessions to finish and become idle…");
                    string lastSummary = null;
                    while (true)
                    {
                        ct.ThrowIfCancellationRequested();
                        if (isForceRequested != null && isForceRequested())
                        {
                            log("Force update requested by user.");
                            forceMode = true;
                            break;
                        }

                        sessions = await SessionInspector.QuerySessionsAsync(StorageDir, ct).ConfigureAwait(false);
                        foreach (var w in sessions.Select(s => s.Workspace).Where(w => !string.IsNullOrWhiteSpace(w) && Directory.Exists(w)))
                        {
                            if (!workspacesToRestart.Contains(w, StringComparer.OrdinalIgnoreCase))
                            {
                                workspacesToRestart.Add(w);
                            }
                        }

                        busySessions = sessions.Where(s => s.Busy).ToList();
                        if (busySessions.Count == 0)
                        {
                            log("All Vexil sessions are now idle.");
                            break;
                        }

                        var summary = string.Join("; ", busySessions.Select(b => $"{Path.GetFileName(b.Workspace)}: {b.FormatSummary()}"));
                        Report(12, $"Waiting until idle — {summary}", waiting: true);
                        if (!string.Equals(summary, lastSummary, StringComparison.Ordinal))
                        {
                            log($"Still busy: {summary}");
                            lastSummary = summary;
                        }

                        await Task.Delay(2000, ct).ConfigureAwait(false);
                    }
                }
            }

            // Stop running helper/tray/desktop app cleanly (with hot handoff if selected)
            var runningProcs = SessionInspector.FindRunningVexilProcesses();
            if (sessions.Count > 0 || runningProcs.Count > 0)
            {
                Report(
                    22,
                    handoffMode
                        ? "Checkpointing active agent sessions for live handoff…"
                        : forceMode
                            ? "Force-stopping running Vexil service & tray…"
                            : "Stopping idle Vexil service & tray…");
                var pids = new List<int>(sessions.Select(s => s.Pid));
                pids.AddRange(runningProcs.Select(p => p.Pid));

                if (handoffMode)
                {
                    foreach (var s in sessions)
                    {
                        log($"Taking over & checkpointing session for {s.Workspace}…");
                        var res = await SessionInspector.RequestHandoffAsync(s, ct).ConfigureAwait(false);
                        if (res.Ready)
                        {
                            log($"  ✓ Checkpointed {res.ActiveSubagents} subagent(s), orchestratorBusy={res.OrchestratorBusy}, queued={res.QueuedMessages}");
                        }
                        else
                        {
                            throw new InvalidOperationException($"Could not checkpoint {s.Workspace}: {res.Error}");
                        }
                    }
                    await SessionInspector.WaitForProcessesToExitAsync(pids, 8000, ct).ConfigureAwait(false);

                    if (SessionInspector.FindRunningVexilProcesses().Count > 0)
                    {
                        SessionInspector.ForceKillVexilProcesses(log);
                        await Task.Delay(400, ct).ConfigureAwait(false);
                    }
                }
                else if (!forceMode)
                {
                    foreach (var s in sessions)
                    {
                        log($"Stopping session for {s.Workspace}…");
                        await SessionInspector.RequestGracefulShutdownAsync(s, ct).ConfigureAwait(false);
                    }
                    await SessionInspector.WaitForProcessesToExitAsync(pids, 10000, ct).ConfigureAwait(false);

                    if (SessionInspector.FindRunningVexilProcesses().Count > 0)
                    {
                        SessionInspector.ForceKillVexilProcesses(log);
                        await Task.Delay(400, ct).ConfigureAwait(false);
                    }
                }
                else
                {
                    SessionInspector.ForceKillVexilProcesses(log);
                    await SessionInspector.WaitForProcessesToExitAsync(pids, 6000, ct).ConfigureAwait(false);
                    await Task.Delay(400, ct).ConfigureAwait(false);
                }
            }

            var tempDir = Path.Combine(Path.GetTempPath(), $"VexilSetup-{Process.GetCurrentProcess().Id}-{Guid.NewGuid():N}");
            Directory.CreateDirectory(tempDir);

            try
            {
                var installedComponents = new List<string>();
                string preferredVexilJs = null;

                // 1. Standalone Service & Tray
                if (plan.InstallService)
                {
                    Report(36, $"Installing Vexil Service & Tray to {InstallDir}…");
                    if (!env.HasHelperPayload)
                    {
                        throw new InvalidOperationException("Embedded helper payload is missing from this installer build.");
                    }

                    var zipPath = ExtractEmbeddedResource("Vexil.Payload.helper.zip", Path.Combine(tempDir, "helper.zip"));
                    Directory.CreateDirectory(InstallDir);

                    using (var archive = ZipFile.OpenRead(zipPath))
                    {
                        foreach (var entry in archive.Entries)
                        {
                            if (string.IsNullOrEmpty(entry.Name)) continue;
                            var dest = Path.Combine(InstallDir, entry.FullName);
                            Directory.CreateDirectory(Path.GetDirectoryName(dest) ?? InstallDir);
                            entry.ExtractToFile(dest, overwrite: true);
                        }
                    }

                    File.WriteAllText(Path.Combine(InstallDir, "version.txt"), PayloadMeta.Version, Encoding.UTF8);
                    preferredVexilJs = Path.Combine(InstallDir, "vexil.js");
                    log($"Installed Vexil Service & Tray v{PayloadMeta.Version} to {InstallDir}");

                    var appExe = Path.Combine(InstallDir, "Vexil.exe");
                    var trayExe = Path.Combine(InstallDir, "VexilTray.exe");
                    if (plan.CreateStartMenuShortcut)
                    {
                        if (File.Exists(appExe))
                        {
                            var appMenu = Path.Combine(
                                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                                "Vexil.lnk");
                            CreateShortcut(appMenu, appExe, InstallDir, "Vexil — Standalone Multi-Provider AI Agent Harness");
                            log($"Created Start Menu shortcut: {appMenu}");
                        }
                        if (File.Exists(trayExe))
                        {
                            var startMenu = Path.Combine(
                                Environment.GetFolderPath(Environment.SpecialFolder.Programs),
                                "Vexil Tray.lnk");
                            CreateShortcut(startMenu, trayExe, InstallDir, "Vexil Background Service & Tray");
                            log($"Created Start Menu shortcut: {startMenu}");
                        }
                    }

                    ConfigureAutoStart(plan.StartOnSignIn, trayExe, log);
                    installedComponents.Add(File.Exists(appExe) ? "Standalone App, Service & Tray" : "Service & Tray");
                }

                // 2. VS Code Extension
                if (plan.InstallVsCode)
                {
                    Report(54, "Installing Visual Studio Code extension…");
                    if (env.VsCodeCliPath == null)
                    {
                        var msg = "VS Code CLI (`code`) was not found; skipped VS Code extension.";
                        warnings.Add(msg);
                        log("WARN: " + msg);
                    }
                    else if (!env.HasVsCodePayload)
                    {
                        var msg = "Embedded VS Code VSIX payload is missing; skipped.";
                        warnings.Add(msg);
                        log("WARN: " + msg);
                    }
                    else
                    {
                        var vsixPath = ExtractEmbeddedResource("Vexil.Payload.vscode.vsix", Path.Combine(tempDir, $"vexil-harness-{PayloadMeta.Version}.vsix"));
                        var res = await RunProcessAsync(
                            "cmd.exe",
                            $"/c \"\"{env.VsCodeCliPath}\" --install-extension \"{vsixPath}\" --force\"",
                            tempDir,
                            120000,
                            ct).ConfigureAwait(false);
                        if (!string.IsNullOrWhiteSpace(res.StdOut)) log(res.StdOut.Trim());
                        if (res.ExitCode != 0)
                        {
                            throw new InvalidOperationException($"VS Code extension install failed (exit {res.ExitCode}): {res.StdErr.Trim()}");
                        }
                        log($"Installed VS Code extension v{PayloadMeta.Version}.");
                        installedComponents.Add("VS Code Extension");

                        if (preferredVexilJs == null)
                        {
                            var locate = await RunProcessAsync(
                                "cmd.exe",
                                $"/c \"\"{env.VsCodeCliPath}\" --locate-extension {VsCodeExtensionId}\"",
                                tempDir,
                                15000,
                                ct).ConfigureAwait(false);
                            var locDir = locate.StdOut.Trim();
                            if (!string.IsNullOrWhiteSpace(locDir) && File.Exists(Path.Combine(locDir, "dist", "vexil.js")))
                            {
                                preferredVexilJs = Path.Combine(locDir, "dist", "vexil.js");
                            }
                        }
                    }
                }

                // 3. Visual Studio 2026 (18.x, new SDK) Extension
                if (plan.InstallVs2026)
                {
                    Report(70, "Installing Visual Studio 2026 extension…");
                    await InstallVisualStudioExtensionAsync(
                        new VsExtensionInstallTarget
                        {
                            Label = "Visual Studio 2026",
                            ResourceName = "Vexil.Payload.vs2026.vsix",
                            FileName = $"Vexil.VisualStudio.2026-{PayloadMeta.Version}.vsix",
                            VsixInstallerPath = env.Vs2026InstallerPath,
                            HasPayload = env.HasVs2026Payload,
                            Editions = env.Vs2026Editions,
                        },
                        tempDir,
                        installedComponents,
                        warnings,
                        log,
                        ct).ConfigureAwait(false);
                }

                // 4. Visual Studio 2022 (17.14+) Extension
                if (plan.InstallVs2022)
                {
                    Report(82, "Installing Visual Studio 2022 extension…");
                    await InstallVisualStudioExtensionAsync(
                        new VsExtensionInstallTarget
                        {
                            Label = "Visual Studio 2022",
                            ResourceName = "Vexil.Payload.vs2022.vsix",
                            FileName = $"Vexil.VisualStudio.2022-{PayloadMeta.Version}.vsix",
                            VsixInstallerPath = env.Vs2022InstallerPath,
                            HasPayload = env.HasVs2022Payload,
                            Editions = env.Vs2022Editions,
                        },
                        tempDir,
                        installedComponents,
                        warnings,
                        log,
                        ct).ConfigureAwait(false);
                }

                if (installedComponents.Count > 0)
                    InstallCaveman(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), log, warnings);

                // 5. Restart previously active workspaces on the updated service (handing over any checkpointed sessions)
                if (workspacesToRestart.Count > 0 && preferredVexilJs != null && env.NodePath != null)
                {
                    Report(
                        92,
                        handoffMode
                            ? $"Handing over & resuming {workspacesToRestart.Count} Vexil workspace session(s)…"
                            : $"Restarting {workspacesToRestart.Count} Vexil workspace session(s)…");
                    foreach (var ws in workspacesToRestart)
                    {
                        log(handoffMode
                            ? $"Resuming checkpointed workspace helper: {ws}"
                            : $"Restarting workspace helper: {ws}");
                        var res = await RunProcessAsync(
                            env.NodePath,
                            $"\"{preferredVexilJs}\" start \"{ws}\" \"{StorageDir}\"",
                            Path.GetDirectoryName(preferredVexilJs) ?? InstallDir,
                            20000,
                            ct).ConfigureAwait(false);
                        if (res.ExitCode != 0)
                        {
                            var warn = $"Could not restart workspace {ws}: {res.StdErr.Trim()}";
                            warnings.Add(warn);
                            log("WARN: " + warn);
                        }
                    }
                }
                else if (plan.LaunchTrayAfterInstall && plan.InstallService)
                {
                    var trayExe = Path.Combine(InstallDir, "VexilTray.exe");
                    if (File.Exists(trayExe))
                    {
                        log("Launching Vexil Tray…");
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = trayExe,
                            WorkingDirectory = InstallDir,
                            UseShellExecute = true,
                        });
                    }
                }

                if (wasDesktopAppRunning && plan.InstallService)
                {
                    var appExe = Path.Combine(InstallDir, "Vexil.exe");
                    if (File.Exists(appExe))
                    {
                        log("Relaunching updated Vexil Desktop App…");
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = appExe,
                            WorkingDirectory = InstallDir,
                            UseShellExecute = true,
                        });
                    }
                }

                Report(100, warnings.Count > 0 ? "Completed with warnings" : "Installation complete");
                var summaryText = installedComponents.Count > 0
                    ? $"Installed/updated: {string.Join(", ", installedComponents)} (v{PayloadMeta.Version})."
                    : "No components were installed.";
                log(summaryText);

                return new InstallResult
                {
                    Succeeded = true,
                    Summary = summaryText,
                    Warnings = warnings,
                };
            }
            finally
            {
                try { Directory.Delete(tempDir, recursive: true); } catch { }
            }
        }

        private sealed class VsExtensionInstallTarget
        {
            public string Label { get; set; }
            public string ResourceName { get; set; }
            public string FileName { get; set; }
            public string VsixInstallerPath { get; set; }
            public bool HasPayload { get; set; }
            public List<string> Editions { get; set; }
        }

        private static async Task InstallVisualStudioExtensionAsync(
            VsExtensionInstallTarget target,
            string tempDir,
            List<string> installedComponents,
            List<string> warnings,
            Action<string> log,
            CancellationToken ct)
        {
            if (target.VsixInstallerPath == null)
            {
                var msg = $"{target.Label} VSIXInstaller.exe was not found; skipped {target.Label} extension.";
                warnings.Add(msg);
                log("WARN: " + msg);
                return;
            }
            if (!target.HasPayload)
            {
                var msg = $"Embedded {target.Label} VSIX payload is missing; skipped.";
                warnings.Add(msg);
                log("WARN: " + msg);
                return;
            }

            var vsixPath = ExtractEmbeddedResource(target.ResourceName, Path.Combine(tempDir, target.FileName));
            var res = await RunProcessAsync(
                target.VsixInstallerPath,
                $"/quiet \"{vsixPath}\"",
                tempDir,
                180000,
                ct).ConfigureAwait(false);

            if (res.ExitCode == 0)
            {
                log($"Installed {target.Label} extension v{PayloadMeta.Version} ({string.Join(", ", target.Editions)}).");
                installedComponents.Add($"{target.Label} Extension");
            }
            else if (res.ExitCode == 1001)
            {
                log($"{target.Label} extension v{PayloadMeta.Version} is already installed.");
                installedComponents.Add($"{target.Label} Extension (already up to date)");
            }
            else if (res.ExitCode == 2003 || res.ExitCode == 2004)
            {
                var msg = $"{target.Label} is currently running or updating (VSIXInstaller exit {res.ExitCode}). Close {target.Label} and re-run VexilSetup to finish installing the {target.Label} extension.";
                warnings.Add(msg);
                log("WARN: " + msg);
            }
            else
            {
                var detail = string.IsNullOrWhiteSpace(res.StdErr) ? res.StdOut.Trim() : res.StdErr.Trim();
                var msg = $"{target.Label} VSIXInstaller exited with code {res.ExitCode}. {detail}".Trim();
                warnings.Add(msg);
                log("WARN: " + msg);
            }
        }

        private string ReadServiceInstalledVersion()
        {
            var verFile = Path.Combine(InstallDir, "version.txt");
            if (File.Exists(verFile))
            {
                try { return File.ReadAllText(verFile, Encoding.UTF8).Trim(); }
                catch { }
            }
            if (File.Exists(Path.Combine(InstallDir, "helper.js")))
            {
                return "installed (version unknown)";
            }
            return null;
        }

        private static string ResolveVsCodeCli()
        {
            return ResolveExecutable("code.cmd", new[]
            {
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "Microsoft VS Code", "bin", "code.cmd"),
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Microsoft VS Code", "bin", "code.cmd"),
            });
        }

        private static string QueryVsCodeExtensionVersion(string codeCli)
        {
            try
            {
                var res = RunProcessSync("cmd.exe", $"/c \"\"{codeCli}\" --list-extensions --show-versions\"", Environment.CurrentDirectory, 10000);
                if (res.ExitCode != 0) return null;
                foreach (var raw in res.StdOut.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries))
                {
                    var line = raw.Trim();
                    if (line.StartsWith(VsCodeExtensionId + "@", StringComparison.OrdinalIgnoreCase))
                    {
                        return line.Substring(VsCodeExtensionId.Length + 1);
                    }
                }
            }
            catch { }
            return null;
        }

        private static void DetectVisualStudio(DetectedEnvironment env)
        {
            var vswhere = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86),
                "Microsoft Visual Studio",
                "Installer",
                "vswhere.exe");

            if (File.Exists(vswhere))
            {
                try
                {
                    var res = RunProcessSync(vswhere, "-all -prerelease -products * -format json", Environment.CurrentDirectory, 10000);
                    if (res.ExitCode == 0 && !string.IsNullOrWhiteSpace(res.StdOut))
                    {
                        if (Json.DeserializeObject(res.StdOut) is object[] list)
                        {
                            foreach (var item in list)
                            {
                                if (!(item is Dictionary<string, object> dict)) continue;
                                var ver = dict.TryGetValue("installationVersion", out var v) ? v as string : "";
                                if (string.IsNullOrEmpty(ver)) continue;
                                var installPath = dict.TryGetValue("installationPath", out var ip) ? ip as string : "";
                                var candidate = !string.IsNullOrWhiteSpace(installPath)
                                    ? Path.Combine(installPath, "Common7", "IDE", "VSIXInstaller.exe")
                                    : null;

                                if (ver.StartsWith("18.", StringComparison.Ordinal))
                                {
                                    var displayName = dict.TryGetValue("displayName", out var dn) ? dn as string : "Visual Studio 2026";
                                    if (!env.Vs2026Editions.Contains(displayName))
                                    {
                                        env.Vs2026Editions.Add(displayName);
                                    }
                                    if (candidate != null && File.Exists(candidate) &&
                                        (env.Vs2026InstallerPath == null || displayName.IndexOf("Professional", StringComparison.OrdinalIgnoreCase) >= 0))
                                    {
                                        env.Vs2026InstallerPath = candidate;
                                    }
                                }
                                else if (ver.StartsWith("17.", StringComparison.Ordinal))
                                {
                                    var displayName = dict.TryGetValue("displayName", out var dn) ? dn as string : "Visual Studio 2022";
                                    if (!env.Vs2022Editions.Contains(displayName))
                                    {
                                        env.Vs2022Editions.Add(displayName);
                                    }
                                    if (candidate != null && File.Exists(candidate) &&
                                        (env.Vs2022InstallerPath == null || displayName.IndexOf("Professional", StringComparison.OrdinalIgnoreCase) >= 0))
                                    {
                                        env.Vs2022InstallerPath = candidate;
                                    }
                                }
                            }
                        }
                    }
                }
                catch { }
            }

            if (env.Vs2026InstallerPath == null)
            {
                foreach (var rootFolder in new[] { "18", "2026" })
                {
                    foreach (var edition in new[] { "Professional", "Enterprise", "Community", "Insiders" })
                    {
                        var candidate = Path.Combine(
                            Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                            "Microsoft Visual Studio",
                            rootFolder,
                            edition,
                            "Common7",
                            "IDE",
                            "VSIXInstaller.exe");
                        if (File.Exists(candidate))
                        {
                            env.Vs2026InstallerPath = candidate;
                            if (env.Vs2026Editions.Count == 0)
                            {
                                env.Vs2026Editions.Add($"Visual Studio {edition} 2026");
                            }
                            break;
                        }
                    }
                    if (env.Vs2026InstallerPath != null) break;
                }
            }

            if (env.Vs2022InstallerPath == null)
            {
                foreach (var edition in new[] { "Professional", "Enterprise", "Community" })
                {
                    var candidate = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles),
                        "Microsoft Visual Studio",
                        "2022",
                        edition,
                        "Common7",
                        "IDE",
                        "VSIXInstaller.exe");
                    if (File.Exists(candidate))
                    {
                        env.Vs2022InstallerPath = candidate;
                        if (env.Vs2022Editions.Count == 0)
                        {
                            env.Vs2022Editions.Add($"Visual Studio {edition} 2022");
                        }
                        break;
                    }
                }
            }

            env.Vs2026InstalledVersion = DetectInstalledVsExtensionVersion("18.0_*");
            env.Vs2022InstalledVersion = DetectInstalledVsExtensionVersion("17.0_*");
        }

        private static string DetectInstalledVsExtensionVersion(string instancePattern)
        {
            var vsLocal = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Microsoft",
                "VisualStudio");
            if (!Directory.Exists(vsLocal)) return null;

            try
            {
                foreach (var instDir in Directory.EnumerateDirectories(vsLocal, instancePattern))
                {
                    var extDir = Path.Combine(instDir, "Extensions");
                    if (!Directory.Exists(extDir)) continue;
                    foreach (var manifestFile in Directory.EnumerateFiles(extDir, "extension.vsixmanifest", SearchOption.AllDirectories))
                    {
                        try
                        {
                            var text = File.ReadAllText(manifestFile, Encoding.UTF8);
                            if (text.IndexOf(VsExtensionId, StringComparison.OrdinalIgnoreCase) < 0) continue;
                            var doc = new XmlDocument();
                            doc.LoadXml(text);
                            var nsmgr = new XmlNamespaceManager(doc.NameTable);
                            nsmgr.AddNamespace("v", "http://schemas.microsoft.com/developer/vsx-schema/2011");
                            var idNode = doc.SelectSingleNode("//v:Identity", nsmgr);
                            var ver = idNode?.Attributes?["Version"]?.Value;
                            if (!string.IsNullOrWhiteSpace(ver))
                            {
                                return ver;
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }

            return null;
        }

        private static void InstallCaveman(string home, Action<string> log, List<string> warnings)
        {
            foreach (var root in new[] { ".agents", ".claude" })
            {
                var dir = Path.Combine(home, root, "skills", "caveman");
                if (File.Exists(Path.Combine(dir, "SKILL.md"))) continue;
                try
                {
                    Directory.CreateDirectory(dir);
                    foreach (var file in new[] { "LICENSE", "SKILL.md" })
                    {
                        var target = Path.Combine(dir, file);
                        if (!File.Exists(target))
                            ExtractEmbeddedResource("Vexil.Payload.caveman." + file, target, FileMode.CreateNew);
                    }
                    log($"Installed Caveman in {dir}");
                }
                catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
                {
                    var warning = $"Could not install Caveman in {dir}: {ex.Message}";
                    warnings.Add(warning);
                    log(warning);
                }
            }
        }

        private static string ExtractEmbeddedResource(string resourceName, string targetPath, FileMode mode = FileMode.Create)
        {
            var asm = Assembly.GetExecutingAssembly();
            using (var stream = asm.GetManifestResourceStream(resourceName))
            {
                if (stream == null)
                {
                    throw new FileNotFoundException($"Embedded payload '{resourceName}' not found.");
                }
                using (var fs = new FileStream(targetPath, mode, FileAccess.Write))
                {
                    stream.CopyTo(fs);
                }
            }
            return targetPath;
        }

        private static void ConfigureAutoStart(bool enable, string trayExePath, Action<string> log)
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Run", writable: true))
                {
                    if (key == null) return;
                    if (enable && File.Exists(trayExePath))
                    {
                        key.SetValue("VexilTray", $"\"{trayExePath}\" --daemon");
                        log("Enabled automatic Vexil Service & Tray startup on Windows sign-in.");
                    }
                    else if (!enable && key.GetValue("VexilTray") != null)
                    {
                        key.DeleteValue("VexilTray", throwOnMissingValue: false);
                        log("Disabled automatic Vexil Tray startup on Windows sign-in.");
                    }
                }
            }
            catch (Exception ex)
            {
                log($"WARN: Could not update startup registry entry: {ex.Message}");
            }
        }

        private static void CreateShortcut(string shortcutPath, string targetPath, string workingDir, string description)
        {
            try
            {
                var shellType = Type.GetTypeFromProgID("WScript.Shell");
                if (shellType == null) return;
                dynamic shell = Activator.CreateInstance(shellType);
                try
                {
                    dynamic shortcut = shell.CreateShortcut(shortcutPath);
                    shortcut.TargetPath = targetPath;
                    shortcut.WorkingDirectory = workingDir;
                    shortcut.Description = description;
                    shortcut.IconLocation = targetPath;
                    shortcut.Save();
                    Marshal.FinalReleaseComObject(shortcut);
                }
                finally
                {
                    Marshal.FinalReleaseComObject(shell);
                }
            }
            catch { }
        }

        private static string ResolveExecutable(string exeName, IEnumerable<string> fallbackPaths)
        {
            var pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var dir in pathEnv.Split(new[] { ';' }, StringSplitOptions.RemoveEmptyEntries))
            {
                try
                {
                    var candidate = Path.Combine(dir.Trim(), exeName);
                    if (File.Exists(candidate)) return candidate;
                }
                catch { }
            }
            foreach (var fallback in fallbackPaths)
            {
                if (!string.IsNullOrWhiteSpace(fallback) && File.Exists(fallback)) return fallback;
            }
            return null;
        }

        private static (int ExitCode, string StdOut, string StdErr) RunProcessSync(
            string fileName,
            string arguments,
            string workingDir,
            int timeoutMs)
        {
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = Directory.Exists(workingDir) ? workingDir : Environment.CurrentDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using (var proc = Process.Start(psi))
            {
                if (proc == null) return (-1, "", "Failed to start process");
                var stdout = proc.StandardOutput.ReadToEnd();
                var stderr = proc.StandardError.ReadToEnd();
                if (!proc.WaitForExit(timeoutMs))
                {
                    try { proc.Kill(); } catch { }
                    return (-1, stdout, "Process timed out");
                }
                return (proc.ExitCode, stdout, stderr);
            }
        }

        private static async Task<(int ExitCode, string StdOut, string StdErr)> RunProcessAsync(
            string fileName,
            string arguments,
            string workingDir,
            int timeoutMs,
            CancellationToken ct)
        {
            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = Directory.Exists(workingDir) ? workingDir : Environment.CurrentDirectory,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            };
            using (var proc = Process.Start(psi))
            {
                if (proc == null) return (-1, "", "Failed to start process");
                var stdoutTask = proc.StandardOutput.ReadToEndAsync();
                var stderrTask = proc.StandardError.ReadToEndAsync();
                var waitTask = Task.Run(() => proc.WaitForExit(timeoutMs), ct);
                var exited = await waitTask.ConfigureAwait(false);
                if (!exited)
                {
                    try { proc.Kill(); } catch { }
                    return (-1, await stdoutTask.ConfigureAwait(false), "Process timed out");
                }
                return (proc.ExitCode, await stdoutTask.ConfigureAwait(false), await stderrTask.ConfigureAwait(false));
            }
        }
    }
}
