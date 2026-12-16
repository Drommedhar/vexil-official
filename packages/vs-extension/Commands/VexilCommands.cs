using System;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Extensibility;
using Microsoft.VisualStudio.Extensibility.Commands;
using Microsoft.VisualStudio.Extensibility.VSSdkCompatibility;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Interop;

namespace Vexil.VisualStudio.Commands
{
    internal static class VexilMenuContributions
    {
        [VisualStudioContribution]
        public static MenuConfiguration VexilExtensionsMenu => new("%Vexil.Menu.DisplayName%")
        {
            Placements = new[]
            {
                CommandPlacement.KnownPlacements.ExtensionsMenu,
            },
            Children = new[]
            {
                MenuChild.Command<OpenVexilCommand>(),
                MenuChild.Separator,
                MenuChild.Command<StartHelperCommand>(),
                MenuChild.Command<RefreshUsageCommand>(),
                MenuChild.Command<OpenMemoryIndexCommand>(),
            },
        };
    }

    internal static class VexilPackageLoader
    {
        public static async Task<VexilPackage> LoadAsync(
            AsyncServiceProviderInjection<SVsShell, IVsShell> vsShellInjection,
            CancellationToken cancellationToken)
        {
            var shell = await vsShellInjection.GetServiceAsync();
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);

            var packageGuid = new Guid(VexilPackage.PackageGuidString);
            if (ErrorHandler.Succeeded(shell.IsPackageLoaded(ref packageGuid, out var existing)) &&
                existing is VexilPackage loaded)
            {
                return loaded;
            }

            if (shell is IVsShell7 shell7)
            {
                await shell7.LoadPackageAsync(ref packageGuid);
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
                if (ErrorHandler.Succeeded(shell.IsPackageLoaded(ref packageGuid, out var asyncLoaded)) &&
                    asyncLoaded is VexilPackage asyncPkg)
                {
                    return asyncPkg;
                }
            }

            if (ErrorHandler.Succeeded(shell.LoadPackage(ref packageGuid, out var raw)) &&
                raw is VexilPackage pkg)
            {
                return pkg;
            }

            return null;
        }
    }

    [VisualStudioContribution]
    internal sealed class OpenVexilCommand : Command
    {
        private readonly AsyncServiceProviderInjection<SVsShell, IVsShell> _vsShell;

        public OpenVexilCommand(AsyncServiceProviderInjection<SVsShell, IVsShell> vsShell)
        {
            _vsShell = vsShell;
        }

        public override CommandConfiguration CommandConfiguration => new("%Vexil.OpenVexil.DisplayName%")
        {
            Icon = new(ImageMoniker.KnownValues.Extension, IconSettings.IconAndText),
            Placements = new[]
            {
                CommandPlacement.KnownPlacements.ViewOtherWindowsMenu,
                CommandPlacement.KnownPlacements.ToolsMenu,
            },
            TooltipText = "%Vexil.OpenVexil.Tooltip%",
        };

        public override async Task ExecuteCommandAsync(IClientContext context, CancellationToken cancellationToken)
        {
            var pkg = await VexilPackageLoader.LoadAsync(_vsShell, cancellationToken);
            if (pkg != null)
            {
                await pkg.OpenVexilToolWindowAsync(cancellationToken);
            }
        }
    }

    [VisualStudioContribution]
    internal sealed class StartHelperCommand : Command
    {
        private readonly AsyncServiceProviderInjection<SVsShell, IVsShell> _vsShell;

        public StartHelperCommand(AsyncServiceProviderInjection<SVsShell, IVsShell> vsShell)
        {
            _vsShell = vsShell;
        }

        public override CommandConfiguration CommandConfiguration => new("%Vexil.StartHelper.DisplayName%")
        {
            Icon = new(ImageMoniker.KnownValues.Run, IconSettings.IconAndText),
            TooltipText = "%Vexil.StartHelper.Tooltip%",
        };

        public override async Task ExecuteCommandAsync(IClientContext context, CancellationToken cancellationToken)
        {
            var pkg = await VexilPackageLoader.LoadAsync(_vsShell, cancellationToken);
            if (pkg != null)
            {
                await pkg.StartHelperAsync(cancellationToken);
            }
        }
    }

    [VisualStudioContribution]
    internal sealed class RefreshUsageCommand : Command
    {
        private readonly AsyncServiceProviderInjection<SVsShell, IVsShell> _vsShell;

        public RefreshUsageCommand(AsyncServiceProviderInjection<SVsShell, IVsShell> vsShell)
        {
            _vsShell = vsShell;
        }

        public override CommandConfiguration CommandConfiguration => new("%Vexil.RefreshUsage.DisplayName%")
        {
            Icon = new(ImageMoniker.KnownValues.Refresh, IconSettings.IconAndText),
            TooltipText = "%Vexil.RefreshUsage.Tooltip%",
        };

        public override async Task ExecuteCommandAsync(IClientContext context, CancellationToken cancellationToken)
        {
            var pkg = await VexilPackageLoader.LoadAsync(_vsShell, cancellationToken);
            pkg?.RefreshUsage();
        }
    }

    [VisualStudioContribution]
    internal sealed class OpenMemoryIndexCommand : Command
    {
        private readonly AsyncServiceProviderInjection<SVsShell, IVsShell> _vsShell;

        public OpenMemoryIndexCommand(AsyncServiceProviderInjection<SVsShell, IVsShell> vsShell)
        {
            _vsShell = vsShell;
        }

        public override CommandConfiguration CommandConfiguration => new("%Vexil.OpenMemoryIndex.DisplayName%")
        {
            Icon = new(ImageMoniker.KnownValues.OpenFile, IconSettings.IconAndText),
            TooltipText = "%Vexil.OpenMemoryIndex.Tooltip%",
        };

        public override async Task ExecuteCommandAsync(IClientContext context, CancellationToken cancellationToken)
        {
            var pkg = await VexilPackageLoader.LoadAsync(_vsShell, cancellationToken);
            if (pkg != null)
            {
                await pkg.OpenMemoryIndexAsync(cancellationToken);
            }
        }
    }
}
