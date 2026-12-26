using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Vexil.Installer
{
    internal static class Program
    {
        [DllImport("kernel32.dll")]
        private static extern bool AttachConsole(int dwProcessId);

        [STAThread]
        private static int Main(string[] args)
        {
            var opts = CliOptions.Parse(args);
            if (opts.ShowHelp || opts.CheckOnly || opts.Quiet)
            {
                if (!Console.IsOutputRedirected)
                {
                    AttachConsole(-1);
                }
                return RunCli(opts);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var form = new InstallerForm(opts))
            {
                Application.Run(form);
                return form.ExitCode;
            }
        }

        private static int RunCli(CliOptions opts)
        {
            if (opts.ShowHelp)
            {
                Console.WriteLine($"Vexil Installer v{PayloadMeta.Version}");
                Console.WriteLine("Usage: VexilSetup.exe [options]");
                Console.WriteLine("  --check            Inspect installed versions and active sessions without modifying anything");
                Console.WriteLine("  --quiet            Run headless installation without GUI");
                Console.WriteLine("  --handoff          Checkpoint & take over active agent sessions, update Vexil, and seamlessly resume them");
                Console.WriteLine("  --wait             Wait until all running Vexil sessions are idle before updating");
                Console.WriteLine("  --force            Force-stop running Vexil sessions and update immediately");
                Console.WriteLine("  --no-service       Skip installing standalone Vexil service & tray");
                Console.WriteLine("  --no-vscode        Skip installing VS Code extension");
                Console.WriteLine("  --no-vs2026        Skip installing Visual Studio 2026 extension");
                Console.WriteLine("  --no-vs2022        Skip installing Visual Studio 2022 extension");
                Console.WriteLine("  --no-vs            Skip installing all Visual Studio extensions");
                Console.WriteLine("  --startup          Start Vexil Tray automatically at Windows sign-in");
                Console.WriteLine("  --install-dir DIR  Override service & tray install folder (default: %LOCALAPPDATA%\\Vexil)");
                Console.WriteLine("  --storage DIR      Override Vexil helper storage folder");
                return 0;
            }

            var engine = new InstallerEngine(opts.InstallDir, opts.StorageDir);
            var env = engine.DetectEnvironment();

            if (opts.CheckOnly)
            {
                Console.WriteLine($"Vexil Installer v{PayloadMeta.Version}");
                Console.WriteLine($"Service & Tray:   {(env.ServiceInstalledVersion ?? "not installed")} ({opts.InstallDir})");
                Console.WriteLine($"VS Code:          {(env.VsCodeCliPath != null ? (env.VsCodeInstalledVersion ?? "not installed") : "VS Code not found")}");
                Console.WriteLine($"Visual Studio 26: {(env.Vs2026Editions.Count > 0 ? $"{string.Join(", ", env.Vs2026Editions)} ({env.Vs2026InstalledVersion ?? "not installed"})" : "VS 2026 not found")}");
                Console.WriteLine($"Visual Studio 22: {(env.Vs2022Editions.Count > 0 ? $"{string.Join(", ", env.Vs2022Editions)} ({env.Vs2022InstalledVersion ?? "not installed"})" : "VS 2022 not found")}");
                Console.WriteLine($"Node.js:          {(env.NodePath ?? "not found")}");
                var sessions = SessionInspector.QuerySessionsAsync(opts.StorageDir, CancellationToken.None).GetAwaiter().GetResult();
                Console.WriteLine($"Active sessions:  {sessions.Count}");
                foreach (var s in sessions)
                {
                    Console.WriteLine($"  - {s.Workspace} (PID {s.Pid}, busy={s.Busy}, agents={s.ActiveAgents.Count}, pending={s.PendingCount}, queued={s.QueuedCount})");
                }
                return 0;
            }

            var plan = new InstallPlan
            {
                InstallService = opts.InstallService,
                InstallVsCode = opts.InstallVsCode && env.VsCodeCliPath != null,
                InstallVs2026 = opts.InstallVs2026 && env.Vs2026Editions.Count > 0,
                InstallVs2022 = opts.InstallVs2022 && env.Vs2022Editions.Count > 0,
                CreateStartMenuShortcut = opts.InstallService,
                StartOnSignIn = opts.StartOnSignIn,
                LaunchTrayAfterInstall = false,
            };

            try
            {
                BusyResolutionStrategy strategy = opts.Handoff
                    ? BusyResolutionStrategy.HotHandoff
                    : opts.Force
                        ? BusyResolutionStrategy.Force
                        : opts.Wait
                            ? BusyResolutionStrategy.WaitUntilIdle
                            : BusyResolutionStrategy.Abort;

                var result = engine.ExecuteAsync(
                    plan,
                    (busySessions, ct) =>
                    {
                        if (strategy != BusyResolutionStrategy.Abort) return Task.FromResult(strategy);
                        Console.Error.WriteLine("Vexil has active work in progress:");
                        foreach (var s in busySessions)
                        {
                            Console.Error.WriteLine($"  - {s.Workspace}: {s.FormatSummary()}");
                        }
                        Console.Error.WriteLine("Re-run with --handoff to hot-update and resume agents, --wait to wait until idle, or --force to stop active runs immediately.");
                        return Task.FromResult(BusyResolutionStrategy.Abort);
                    },
                    line => Console.WriteLine(line),
                    null,
                    CancellationToken.None,
                    handoffMode: opts.Handoff).GetAwaiter().GetResult();

                return result.Succeeded ? 0 : 1;
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine($"Installation failed: {ex.Message}");
                return 1;
            }
        }
    }

    internal sealed class CliOptions
    {
        public bool ShowHelp { get; set; }
        public bool CheckOnly { get; set; }
        public bool Quiet { get; set; }
        public bool Handoff { get; set; }
        public bool Wait { get; set; }
        public bool Force { get; set; }
        public bool InstallService { get; set; } = true;
        public bool InstallVsCode { get; set; } = true;
        public bool InstallVs2026 { get; set; } = true;
        public bool InstallVs2022 { get; set; } = true;
        public bool StartOnSignIn { get; set; }
        public string InstallDir { get; set; } = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Vexil");
        public string StorageDir { get; set; } = SessionInspector.DefaultStorageDir();

        public static CliOptions Parse(string[] args)
        {
            var opts = new CliOptions();
            for (var i = 0; i < args.Length; i++)
            {
                var arg = args[i];
                switch (arg.ToLowerInvariant())
                {
                    case "-h":
                    case "--help":
                    case "/?":
                        opts.ShowHelp = true;
                        break;
                    case "--check":
                        opts.CheckOnly = true;
                        break;
                    case "--quiet":
                    case "/quiet":
                        opts.Quiet = true;
                        break;
                    case "--handoff":
                    case "--hot-update":
                        opts.Handoff = true;
                        break;
                    case "--wait":
                        opts.Wait = true;
                        break;
                    case "--force":
                        opts.Force = true;
                        break;
                    case "--no-service":
                        opts.InstallService = false;
                        break;
                    case "--no-vscode":
                        opts.InstallVsCode = false;
                        break;
                    case "--no-vs2026":
                        opts.InstallVs2026 = false;
                        break;
                    case "--no-vs2022":
                        opts.InstallVs2022 = false;
                        break;
                    case "--no-vs":
                        opts.InstallVs2026 = false;
                        opts.InstallVs2022 = false;
                        break;
                    case "--startup":
                        opts.StartOnSignIn = true;
                        break;
                    case "--install-dir":
                        if (i + 1 < args.Length) opts.InstallDir = Path.GetFullPath(args[++i]);
                        break;
                    case "--storage":
                        if (i + 1 < args.Length) opts.StorageDir = Path.GetFullPath(args[++i]);
                        break;
                }
            }
            return opts;
        }
    }
}
