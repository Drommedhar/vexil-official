using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Controls;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Threading;
using Microsoft.Web.WebView2.Core;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Vexil.VisualStudio.Services;

namespace Vexil.VisualStudio
{
    public partial class VexilToolWindowControl : UserControl, IDisposable
    {
        private const string AppHost = "vexil.app";
        private const string WorkspaceHost = "vexil.workspace";

        private readonly string _webviewDir;
        private readonly VexilHostBridge _bridge;
        private readonly JoinableTaskFactory _jtf;
        private bool _initialized;
        private bool _disposed;
        private string _mappedWorkspaceRoot;

        public VexilToolWindowControl(string webviewDir, VexilHostBridge bridge, JoinableTaskFactory jtf)
        {
            InitializeComponent();
            _webviewDir = webviewDir ?? throw new ArgumentNullException(nameof(webviewDir));
            _bridge = bridge ?? throw new ArgumentNullException(nameof(bridge));
            _jtf = jtf ?? throw new ArgumentNullException(nameof(jtf));

            Loaded += OnLoaded;
            IsVisibleChanged += OnIsVisibleChanged;
            VSColorTheme.ThemeChanged += OnThemeChanged;
        }

        public void UpdateWorkspaceMapping(string workspaceRoot)
        {
            if (!_initialized || _disposed || WebView.CoreWebView2 == null) return;
            _jtf.RunAsync(async () =>
            {
                await _jtf.SwitchToMainThreadAsync();
                ApplyWorkspaceMapping(workspaceRoot);
            }).FileAndForget("vexil/updateWorkspaceMapping");
        }

        private void OnLoaded(object sender, RoutedEventArgs e)
        {
            if (_initialized || _disposed) return;
            _jtf.RunAsync(InitializeWebViewAsync).FileAndForget("vexil/initWebView");
        }

        private void OnIsVisibleChanged(object sender, DependencyPropertyChangedEventArgs e)
        {
            if (_initialized && !_disposed)
            {
                _bridge.SetVisible(IsVisible);
            }
        }

        private void OnThemeChanged(ThemeChangedEventArgs e)
        {
            if (!_initialized || _disposed || WebView.CoreWebView2 == null) return;
            _jtf.RunAsync(async () =>
            {
                await _jtf.SwitchToMainThreadAsync();
                if (!_disposed && WebView.CoreWebView2 != null)
                {
                    await WebView.CoreWebView2.ExecuteScriptAsync(VsThemeCss.BuildCssVariablesScript());
                }
            }).FileAndForget("vexil/themeChanged");
        }

        private async Task InitializeWebViewAsync()
        {
            try
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();

                if (!Directory.Exists(_webviewDir) || !File.Exists(Path.Combine(_webviewDir, "index.html")))
                {
                    ShowFallback("Vexil Webview bundle not found", $"Expected webview assets at {_webviewDir}");
                    return;
                }

                var archDir = RuntimeInformation.ProcessArchitecture == Architecture.Arm64
                    ? "win-arm64"
                    : (Environment.Is64BitProcess ? "win-x64" : "win-x86");
                var nativeDir = Path.Combine(
                    Path.GetDirectoryName(_webviewDir) ?? _webviewDir,
                    "runtimes",
                    archDir,
                    "native");
                if (Directory.Exists(nativeDir))
                {
                    CoreWebView2Environment.SetLoaderDllFolderPath(nativeDir);
                }

                var userDataDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "Vexil",
                    "VisualStudio",
                    "WebView2");
                Directory.CreateDirectory(userDataDir);

                var env = await CoreWebView2Environment.CreateAsync(null, userDataDir);
                await WebView.EnsureCoreWebView2Async(env);

                var core = WebView.CoreWebView2;
                core.Settings.IsStatusBarEnabled = false;
                core.Settings.AreDefaultContextMenusEnabled = true;
                core.Settings.AreDevToolsEnabled = true;

                core.SetVirtualHostNameToFolderMapping(
                    AppHost,
                    _webviewDir,
                    CoreWebView2HostResourceAccessKind.Allow);

                ApplyWorkspaceMapping(_bridge.WorkspaceRoot);

                await core.AddScriptToExecuteOnDocumentCreatedAsync(BuildVsCodeBridgeShim());
                await core.AddScriptToExecuteOnDocumentCreatedAsync(VsThemeCss.BuildCssVariablesScript());

                core.WebMessageReceived += OnWebMessageReceived;
                core.NavigationCompleted += OnNavigationCompleted;

                _bridge.SetWebviewPoster(PostMessageToWebview);

                _initialized = true;
                core.Navigate($"https://{AppHost}/index.html");
            }
            catch (Exception ex)
            {
                ShowFallback(
                    "Unable to start WebView2 for Vexil",
                    $"Ensure the Microsoft Edge WebView2 Runtime is installed. Details: {ex.Message}");
            }
        }

        private void ApplyWorkspaceMapping(string workspaceRoot)
        {
            var core = WebView.CoreWebView2;
            if (core == null) return;

            if (!string.IsNullOrWhiteSpace(workspaceRoot) && Directory.Exists(workspaceRoot))
            {
                var full = Path.GetFullPath(workspaceRoot);
                if (!string.Equals(_mappedWorkspaceRoot, full, StringComparison.OrdinalIgnoreCase))
                {
                    _mappedWorkspaceRoot = full;
                    core.SetVirtualHostNameToFolderMapping(
                        WorkspaceHost,
                        full,
                        CoreWebView2HostResourceAccessKind.Allow);

                    var metaJson = JsonConvert.SerializeObject(new
                    {
                        path = full,
                        uri = $"https://{WorkspaceHost}",
                    });
                    var encoded = Uri.EscapeDataString(metaJson);
                    var script =
                        "(function(){" +
                        "let m=document.querySelector('meta[name=\"vexil-workspace\"]');" +
                        "if(!m){m=document.createElement('meta');m.name='vexil-workspace';document.head.appendChild(m);}" +
                        $"m.content='{encoded}';" +
                        "})();";
                    _ = core.ExecuteScriptAsync(script);
                }
            }
        }

        private void OnNavigationCompleted(object sender, CoreWebView2NavigationCompletedEventArgs e)
        {
            _jtf.RunAsync(async () =>
            {
                await _jtf.SwitchToMainThreadAsync();
                if (_disposed) return;

                if (e.IsSuccess)
                {
                    FallbackPanel.Visibility = Visibility.Collapsed;
                    WebView.Visibility = Visibility.Visible;
                    await WebView.CoreWebView2.ExecuteScriptAsync(VsThemeCss.BuildCssVariablesScript());
                    ApplyWorkspaceMapping(_bridge.WorkspaceRoot);
                    _bridge.SetVisible(IsVisible);
                }
                else
                {
                    ShowFallback("Failed to load Vexil UI", $"WebView2 navigation error: {e.WebErrorStatus}");
                }
            }).FileAndForget("vexil/navigationCompleted");
        }

        private void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (_disposed) return;
            try
            {
                var json = e.WebMessageAsJson;
                if (string.IsNullOrWhiteSpace(json)) return;
                var msg = JObject.Parse(json);
                _ = _bridge.HandleWebviewMessageAsync(msg);
            }
            catch
            {
                // Ignore malformed messages from webview
            }
        }

        private void PostMessageToWebview(JObject message)
        {
            if (_disposed || !_initialized) return;
            var json = message.ToString(Formatting.None);
            _jtf.RunAsync(async () =>
            {
                await _jtf.SwitchToMainThreadAsync();
                if (!_disposed && WebView.CoreWebView2 != null)
                {
                    WebView.CoreWebView2.PostWebMessageAsJson(json);
                }
            }).FileAndForget("vexil/postMessage");
        }

        private void ShowFallback(string title, string message)
        {
            FallbackTitle.Text = title;
            FallbackMessage.Text = message;
            WebView.Visibility = Visibility.Collapsed;
            FallbackPanel.Visibility = Visibility.Visible;
        }

        private static string BuildVsCodeBridgeShim()
        {
            return @"
(function () {
  if (window.acquireVsCodeApi) return;
  let savedState = undefined;
  const api = {
    postMessage: function (msg) {
      if (window.chrome && window.chrome.webview) {
        window.chrome.webview.postMessage(msg);
      }
    },
    getState: function () { return savedState; },
    setState: function (next) { savedState = next; return next; }
  };
  window.acquireVsCodeApi = function () { return api; };
  if (window.chrome && window.chrome.webview) {
    window.chrome.webview.addEventListener('message', function (ev) {
      window.dispatchEvent(new MessageEvent('message', { data: ev.data }));
    });
  }
})();";
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            VSColorTheme.ThemeChanged -= OnThemeChanged;
            Loaded -= OnLoaded;
            IsVisibleChanged -= OnIsVisibleChanged;
            _bridge.SetWebviewPoster(null);
            try { WebView?.Dispose(); } catch { }
        }
    }
}
