using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using Microsoft.VisualStudio.Shell;
using Vexil.VisualStudio.Commands;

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
            try
            {
                if (Package is VexilPackage vexilPackage)
                {
                    var webviewDir = Path.Combine(vexilPackage.ExtensionDirectory, "webview");
                    _control = new VexilToolWindowControl(webviewDir, vexilPackage.HostBridge, vexilPackage.JoinableTaskFactory);
                    Content = _control;
                    vexilPackage.RegisterToolWindowControl(_control);
                }
            }
            catch (Exception ex)
            {
                VexilCommands.LogError($"VexilToolWindow.Initialize failed: {ex}");
                Content = new Border
                {
                    Padding = new Thickness(20),
                    Background = new SolidColorBrush(Color.FromRgb(0x1E, 0x1E, 0x1E)),
                    Child = new TextBlock
                    {
                        Text = $"Vexil failed to initialize its UI:\n\n{ex.Message}\n\nSee %LOCALAPPDATA%\\Vexil\\VisualStudio\\extension.log",
                        Foreground = Brushes.White,
                        TextWrapping = TextWrapping.Wrap,
                    },
                };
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
