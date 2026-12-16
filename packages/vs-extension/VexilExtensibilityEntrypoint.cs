using Microsoft.Extensions.DependencyInjection;
using Microsoft.VisualStudio.Extensibility;

namespace Vexil.VisualStudio
{
    /// <summary>
    /// Modern VisualStudio.Extensibility entry point for Visual Studio 2026 (18.x) &amp; 2022 (17.14+).
    /// Uses in-process hosting (VSSDK+VisualStudio.Extensibility) so the interactive React + WebView2
    /// tool window runs natively inside Visual Studio while menus and commands use the new SDK.
    /// </summary>
    [VisualStudioContribution]
    internal sealed class VexilExtensibilityEntrypoint : Extension
    {
        public override ExtensionConfiguration ExtensionConfiguration => new()
        {
            RequiresInProcessHosting = true,
        };

        protected override void InitializeServices(IServiceCollection serviceCollection)
        {
            base.InitializeServices(serviceCollection);
        }
    }
}
