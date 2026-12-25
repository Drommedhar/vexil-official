using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Vexil.Desktop;

public sealed class MainForm : Form
{
    private const int DwmwaUseImmersiveDarkMode = 20;

    [DllImport("dwmapi.dll", PreserveSig = true)]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int attrValue, int attrSize);

    private readonly string[] _launchArgs;
    private readonly WebView2 _webView;
    private readonly Label _statusLabel;
    private readonly string _stateFile;
    private Process? _serverProcess;
    private string? _lastWorkspaceDir;

    public MainForm(string[] launchArgs)
    {
        _launchArgs = launchArgs;
        _stateFile = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            "Vexil",
            "Desktop",
            "window.json");

        Text = "Vexil";
        BackColor = Color.FromArgb(30, 30, 30);
        ForeColor = Color.FromArgb(204, 204, 204);
        MinimumSize = new Size(760, 520);
        Size = new Size(1340, 860);
        StartPosition = FormStartPosition.CenterScreen;

        try
        {
            var exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            if (exeIcon != null) Icon = exeIcon;
        }
        catch
        {
            // Ignore icon extraction errors.
        }

        RestoreWindowBounds();

        _statusLabel = new Label
        {
            Text = "Starting Vexil…",
            Dock = DockStyle.Fill,
            TextAlign = ContentAlignment.MiddleCenter,
            Font = new Font("Segoe UI", 11F, FontStyle.Regular),
            ForeColor = Color.FromArgb(180, 180, 180),
            BackColor = Color.FromArgb(30, 30, 30),
        };

        _webView = new WebView2
        {
            Dock = DockStyle.Fill,
            DefaultBackgroundColor = Color.FromArgb(30, 30, 30),
            Visible = false,
        };

        Controls.Add(_webView);
        Controls.Add(_statusLabel);

        Load += async (_, _) => await InitializeAsync();
        FormClosing += (_, _) =>
        {
            SaveWindowBounds();
            StopServerProcess();
        };
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            var dark = 1;
            _ = DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkMode, ref dark, sizeof(int));
        }
        catch
        {
            // Older Windows build without immersive dark mode attribute.
        }
    }

    private async Task InitializeAsync()
    {
        try
        {
            var serverUrl = await StartBackendServerAsync();
            var userDataDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "Vexil",
                "Desktop",
                "WebView2");
            Directory.CreateDirectory(userDataDir);

            var env = await CoreWebView2Environment.CreateAsync(null, userDataDir);
            await _webView.EnsureCoreWebView2Async(env);

            var core = _webView.CoreWebView2;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = true;
            core.Settings.AreDevToolsEnabled = true;
            core.WebMessageReceived += OnWebMessageReceived;
            core.NavigationCompleted += (_, _) =>
            {
                _webView.Visible = true;
                _statusLabel.Visible = false;
            };

            core.Navigate(serverUrl);
        }
        catch (Exception ex)
        {
            _statusLabel.Text =
                $"Could not start Vexil Desktop:\n\n{ex.Message}\n\nEnsure Node.js 20+ and Microsoft Edge WebView2 Runtime are installed.";
        }
    }

    private async Task<string> StartBackendServerAsync()
    {
        var baseDir = AppContext.BaseDirectory;
        var scriptPath = Path.Combine(baseDir, "vexil-app.js");
        if (!File.Exists(scriptPath))
        {
            throw new FileNotFoundException($"Missing Vexil app server bundle at {scriptPath}");
        }

        var psi = new ProcessStartInfo
        {
            FileName = "node",
            WorkingDirectory = baseDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
        };
        psi.ArgumentList.Add(scriptPath);
        psi.ArgumentList.Add("--server-only");
        psi.ArgumentList.Add("--native-dialogs");
        foreach (var arg in _launchArgs)
        {
            psi.ArgumentList.Add(arg);
        }

        var proc = Process.Start(psi) ?? throw new InvalidOperationException("Failed to start Node.js server process.");
        _serverProcess = proc;

        var readyTask = Task.Run(async () =>
        {
            while (!proc.HasExited)
            {
                var line = await proc.StandardOutput.ReadLineAsync();
                if (line == null) break;
                line = line.Trim();
                if (!line.StartsWith("{")) continue;
                try
                {
                    using var doc = JsonDocument.Parse(line);
                    if (doc.RootElement.TryGetProperty("url", out var urlProp))
                    {
                        var url = urlProp.GetString();
                        if (!string.IsNullOrWhiteSpace(url)) return url!;
                    }
                }
                catch
                {
                    // Ignore non-JSON log lines.
                }
            }
            var stderr = await proc.StandardError.ReadToEndAsync();
            throw new InvalidOperationException(
                string.IsNullOrWhiteSpace(stderr)
                    ? "Vexil server exited unexpectedly before signaling ready."
                    : stderr.Trim());
        });

        var timeoutTask = Task.Delay(TimeSpan.FromSeconds(20));
        var completed = await Task.WhenAny(readyTask, timeoutTask);
        if (completed != readyTask)
        {
            throw new TimeoutException("Timed out waiting for local Vexil server to start.");
        }
        return await readyTask;
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            if (!root.TryGetProperty("action", out var actionProp)) return;
            var action = actionProp.GetString();

            if (action == "pick_folder")
            {
                var mode = root.TryGetProperty("mode", out var modeProp) ? modeProp.GetString() ?? "switch" : "switch";
                BeginInvoke(() => HandlePickFolder(mode));
            }
            else if (action == "pick_files")
            {
                var source = root.TryGetProperty("source", out var srcProp) ? srcProp.GetString() ?? "workspace" : "workspace";
                var target = root.TryGetProperty("target", out var tgtProp) ? tgtProp.GetString() ?? "composer" : "composer";
                BeginInvoke(() => HandlePickFiles(source, target));
            }
        }
        catch
        {
            // Ignore malformed messages from webview.
        }
    }

    private void HandlePickFolder(string mode)
    {
        using var dialog = new FolderBrowserDialog
        {
            Description = mode == "add" ? "Add Folder to Vexil Workspace" : "Select Vexil Workspace Folder",
            UseDescriptionForTitle = true,
            ShowNewFolderButton = true,
        };
        if (!string.IsNullOrWhiteSpace(_lastWorkspaceDir) && Directory.Exists(_lastWorkspaceDir))
        {
            dialog.InitialDirectory = _lastWorkspaceDir;
        }
        if (dialog.ShowDialog(this) == DialogResult.OK && !string.IsNullOrWhiteSpace(dialog.SelectedPath))
        {
            _lastWorkspaceDir = dialog.SelectedPath;
            var payload = JsonSerializer.Serialize(new
            {
                type = "folder_picked",
                mode,
                path = dialog.SelectedPath,
            });
            _webView.CoreWebView2?.PostWebMessageAsJson(payload);
        }
    }

    private void HandlePickFiles(string source, string target)
    {
        var imagesOnly = string.Equals(source, "images", StringComparison.OrdinalIgnoreCase);
        using var dialog = new OpenFileDialog
        {
            Title = imagesOnly ? "Attach Image(s)" : "Attach File(s)",
            Multiselect = true,
            Filter = imagesOnly
                ? "Images (*.png;*.jpg;*.jpeg;*.webp;*.gif)|*.png;*.jpg;*.jpeg;*.webp;*.gif|All files (*.*)|*.*"
                : "All files (*.*)|*.*|Images (*.png;*.jpg;*.jpeg;*.webp;*.gif)|*.png;*.jpg;*.jpeg;*.webp;*.gif",
        };
        if (!string.IsNullOrWhiteSpace(_lastWorkspaceDir) && Directory.Exists(_lastWorkspaceDir))
        {
            dialog.InitialDirectory = _lastWorkspaceDir;
        }
        if (dialog.ShowDialog(this) == DialogResult.OK && dialog.FileNames.Length > 0)
        {
            var payload = JsonSerializer.Serialize(new
            {
                type = "files_picked",
                target,
                paths = dialog.FileNames,
            });
            _webView.CoreWebView2?.PostWebMessageAsJson(payload);
        }
    }

    private void StopServerProcess()
    {
        try
        {
            if (_serverProcess != null && !_serverProcess.HasExited)
            {
                _serverProcess.Kill(entireProcessTree: true);
            }
        }
        catch
        {
            // Best-effort cleanup.
        }
        finally
        {
            _serverProcess?.Dispose();
            _serverProcess = null;
        }
    }

    private void RestoreWindowBounds()
    {
        try
        {
            if (!File.Exists(_stateFile)) return;
            var json = File.ReadAllText(_stateFile);
            using var doc = JsonDocument.Parse(json);
            var root = doc.RootElement;
            if (root.TryGetProperty("w", out var w) && root.TryGetProperty("h", out var h))
            {
                var width = Math.Clamp(w.GetInt32(), 760, 3840);
                var height = Math.Clamp(h.GetInt32(), 520, 2160);
                Size = new Size(width, height);
            }
        }
        catch
        {
            // Ignore corrupt window state.
        }
    }

    private void SaveWindowBounds()
    {
        try
        {
            var dir = Path.GetDirectoryName(_stateFile);
            if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
            var bounds = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
            var json = JsonSerializer.Serialize(new { w = bounds.Width, h = bounds.Height });
            File.WriteAllText(_stateFile, json);
        }
        catch
        {
            // Best-effort save.
        }
    }
}
