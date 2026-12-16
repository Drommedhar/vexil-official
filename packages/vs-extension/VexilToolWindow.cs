using System;
using System.IO;
using System.Runtime.InteropServices;
using Microsoft.VisualStudio.Shell;

namespace Vexil.VisualStudio
{
    [Guid(ToolWindowGuidString)]
    public sealed class VexilToolWindow : ToolWindowPane
    {
        public const string ToolWindowGuidString = "f4a1c832-6e90-4b7d-9351-2c8a7e04b613";
        private VexilToolWindowControl _control;

        public VexilToolWindow() : base(null)
        {
            Caption = "Vexil";
        }

        protected override void Initialize()
        {
            base.Initialize();
            if (Package is VexilPackage vexilPackage)
            {
                var webviewDir = Path.Combine(vexilPackage.ExtensionDirectory, "webview");
                _control = new VexilToolWindowControl(webviewDir, vexilPackage.HostBridge, vexilPackage.JoinableTaskFactory);
                Content = _control;
                vexilPackage.RegisterToolWindowControl(_control);
            }
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                if (Package is VexilPackage vexilPackage)
                {
                    vexilPackage.UnregisterToolWindowControl(_control);
                }
                _control?.Dispose();
                _control = null;
            }
            base.Dispose(disposing);
        }
    }
}
