using System;
using System.ComponentModel.Design;
using System.IO;
using System.Threading.Tasks;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;

namespace Vexil.VisualStudio.Commands
{
    internal static class VexilCommands
    {
        public static readonly Guid CommandSet = new Guid("5a7d1e40-9b2c-4f1a-8e3d-6c0b2f7a9d14");

        public const int OpenVexilCommandId = 0x0100;
        public const int StartHelperCommandId = 0x0101;
        public const int RefreshUsageCommandId = 0x0102;
        public const int OpenMemoryIndexCommandId = 0x0103;

        public static async Task InitializeAsync(VexilPackage package)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(package.DisposalToken);

            var commandService = await package.GetServiceAsync(typeof(IMenuCommandService)) as OleMenuCommandService;
            if (commandService == null)
            {
                LogError("OleMenuCommandService was null during VexilCommands.InitializeAsync.");
                return;
            }

            Register(commandService, OpenVexilCommandId, () =>
                RunCommand(package, "Open Vexil", () => package.OpenVexilToolWindowAsync(package.DisposalToken)));

            Register(commandService, StartHelperCommandId, () =>
                RunCommand(package, "Start Vexil Helper", () => package.StartHelperAsync(package.DisposalToken)));

            Register(commandService, RefreshUsageCommandId, () =>
                RunCommand(package, "Refresh Provider Quotas", () =>
                {
                    package.RefreshUsage();
                    return Task.CompletedTask;
                }));

            Register(commandService, OpenMemoryIndexCommandId, () =>
                RunCommand(package, "Open Memory Index", () => package.OpenMemoryIndexAsync(package.DisposalToken)));
        }

        private static void Register(OleMenuCommandService commandService, int commandId, Action invoke)
        {
            var menuCommandId = new CommandID(CommandSet, commandId);
            var menuItem = new OleMenuCommand((_, __) => invoke(), menuCommandId);
            commandService.AddCommand(menuItem);
        }

        private static void RunCommand(VexilPackage package, string label, Func<Task> action)
        {
            package.JoinableTaskFactory.RunAsync(async () =>
            {
                try
                {
                    await action();
                }
                catch (Exception ex)
                {
                    LogError($"{label} failed: {ex}");
                    await package.JoinableTaskFactory.SwitchToMainThreadAsync();
                    VsShellUtilities.ShowMessageBox(
                        package,
                        $"Vexil could not complete \"{label}\":\n\n{ex.Message}\n\nDetails were logged to %LOCALAPPDATA%\\Vexil\\VisualStudio\\extension.log",
                        "Vexil",
                        OLEMSGICON.OLEMSGICON_WARNING,
                        OLEMSGBUTTON.OLEMSGBUTTON_OK,
                        OLEMSGDEFBUTTON.OLEMSGDEFBUTTON_FIRST);
                }
            }).FileAndForget($"vexil/cmd/{label}");
        }

        internal static void LogError(string message)
        {
            try
            {
                var logDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Vexil",
                    "VisualStudio");
                Directory.CreateDirectory(logDir);
                var line = $"[{DateTime.UtcNow:O}] {message}{Environment.NewLine}";
                File.AppendAllText(Path.Combine(logDir, "extension.log"), line);
            }
            catch
            {
                // Ignore logging errors.
            }
        }
    }
}
