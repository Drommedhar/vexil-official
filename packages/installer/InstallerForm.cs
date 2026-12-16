using System;
using System.Collections.Generic;
using System.Drawing;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;

namespace Vexil.Installer
{
    internal sealed class InstallerForm : Form
    {
        private readonly CliOptions _cliOptions;
        private readonly string _storageDir;

        private CheckBox _chkService;
        private CheckBox _chkVsCode;
        private CheckBox _chkVs2026;
        private CheckBox _chkVs2022;
        private CheckBox _chkStartMenu;
        private CheckBox _chkStartup;
        private TextBox _txtInstallDir;
        private Button _btnBrowse;
        private Label _lblServiceStatus;
        private Label _lblVsCodeStatus;
        private Label _lblVs2026Status;
        private Label _lblVs2022Status;
        private Label _lblStatus;
        private ProgressBar _progressBar;
        private TextBox _txtLog;
        private Button _btnInstall;
        private Button _btnForceNow;
        private Button _btnCancel;

        private CancellationTokenSource _cts;
        private volatile bool _forceRequested;
        private bool _isRunning;
        private bool _completed;

        public int ExitCode { get; private set; }

        public InstallerForm(CliOptions options)
        {
            _cliOptions = options;
            _storageDir = options.StorageDir;
            BuildUi();
            Shown += (s, e) => RefreshDetection();
        }

        private void BuildUi()
        {
            Text = $"Vexil Setup — v{PayloadMeta.Version}";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            ClientSize = new Size(640, 614);
            Font = new Font("Segoe UI", 9.5f);
            BackColor = Color.FromArgb(26, 26, 29);
            ForeColor = Color.FromArgb(236, 236, 236);

            try
            {
                Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch { }

            // Header banner
            var header = new Panel
            {
                Dock = DockStyle.Top,
                Height = 76,
                BackColor = Color.FromArgb(34, 34, 38),
                Padding = new Padding(18, 12, 18, 12),
            };

            var logoBox = new PictureBox
            {
                Size = new Size(44, 44),
                Location = new Point(18, 16),
                SizeMode = PictureBoxSizeMode.Zoom,
            };
            try
            {
                using (var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream("Vexil.Payload.vexil.png"))
                {
                    if (stream != null) logoBox.Image = Image.FromStream(stream);
                }
            }
            catch { }

            var title = new Label
            {
                Text = $"Vexil Agent Harness  v{PayloadMeta.Version}",
                Font = new Font("Segoe UI", 13.5f, FontStyle.Bold),
                ForeColor = Color.White,
                AutoSize = true,
                Location = new Point(74, 14),
            };

            var subtitle = new Label
            {
                Text = "Install or update the detached Vexil service & tray, VS Code, Visual Studio 2026 (new SDK), and VS 2022.",
                ForeColor = Color.FromArgb(175, 175, 185),
                AutoSize = true,
                Location = new Point(74, 42),
            };

            header.Controls.AddRange(new Control[] { logoBox, title, subtitle });

            // Component selection box
            var compGroup = new GroupBox
            {
                Text = "Components",
                ForeColor = Color.FromArgb(200, 200, 210),
                Location = new Point(18, 90),
                Size = new Size(604, 272),
            };

            _chkService = new CheckBox
            {
                Text = "Vexil Background Service & Tray",
                Checked = _cliOptions.InstallService,
                AutoSize = true,
                Location = new Point(14, 24),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            };
            _lblServiceStatus = new Label
            {
                Text = "Checking…",
                ForeColor = Color.FromArgb(165, 165, 175),
                Location = new Point(34, 46),
                Size = new Size(555, 18),
            };

            var lblDir = new Label
            {
                Text = "Install folder:",
                ForeColor = Color.FromArgb(175, 175, 185),
                AutoSize = true,
                Location = new Point(34, 70),
            };
            _txtInstallDir = new TextBox
            {
                Text = _cliOptions.InstallDir,
                Location = new Point(122, 67),
                Size = new Size(376, 24),
                BackColor = Color.FromArgb(38, 38, 42),
                ForeColor = Color.White,
                BorderStyle = BorderStyle.FixedSingle,
            };
            _btnBrowse = new Button
            {
                Text = "Browse…",
                Location = new Point(504, 66),
                Size = new Size(84, 26),
                BackColor = Color.FromArgb(56, 56, 62),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
            };
            _btnBrowse.FlatAppearance.BorderSize = 0;
            _btnBrowse.Click += (s, e) =>
            {
                using (var dlg = new FolderBrowserDialog { SelectedPath = _txtInstallDir.Text })
                {
                    if (dlg.ShowDialog(this) == DialogResult.OK)
                    {
                        _txtInstallDir.Text = dlg.SelectedPath;
                        RefreshDetection();
                    }
                }
            };

            _chkVsCode = new CheckBox
            {
                Text = "Visual Studio Code Extension",
                Checked = _cliOptions.InstallVsCode,
                AutoSize = true,
                Location = new Point(14, 102),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            };
            _lblVsCodeStatus = new Label
            {
                Text = "Checking…",
                ForeColor = Color.FromArgb(165, 165, 175),
                Location = new Point(34, 124),
                Size = new Size(555, 18),
            };

            _chkVs2026 = new CheckBox
            {
                Text = "Visual Studio 2026 Extension (New SDK — Pro / Community / Enterprise)",
                Checked = _cliOptions.InstallVs2026,
                AutoSize = true,
                Location = new Point(14, 152),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            };
            _lblVs2026Status = new Label
            {
                Text = "Checking…",
                ForeColor = Color.FromArgb(165, 165, 175),
                Location = new Point(34, 174),
                Size = new Size(555, 22),
            };

            _chkVs2022 = new CheckBox
            {
                Text = "Visual Studio 2022 Extension (Pro / Community / Enterprise)",
                Checked = _cliOptions.InstallVs2022,
                AutoSize = true,
                Location = new Point(14, 206),
                ForeColor = Color.White,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            };
            _lblVs2022Status = new Label
            {
                Text = "Checking…",
                ForeColor = Color.FromArgb(165, 165, 175),
                Location = new Point(34, 228),
                Size = new Size(555, 26),
            };

            compGroup.Controls.AddRange(new Control[]
            {
                _chkService, _lblServiceStatus, lblDir, _txtInstallDir, _btnBrowse,
                _chkVsCode, _lblVsCodeStatus,
                _chkVs2026, _lblVs2026Status,
                _chkVs2022, _lblVs2022Status,
            });

            // Options row
            _chkStartMenu = new CheckBox
            {
                Text = "Create Start Menu shortcut for Vexil Tray",
                Checked = true,
                AutoSize = true,
                Location = new Point(22, 372),
                ForeColor = Color.FromArgb(215, 215, 222),
            };
            _chkStartup = new CheckBox
            {
                Text = "Start Vexil Tray on Windows sign-in",
                Checked = _cliOptions.StartOnSignIn,
                AutoSize = true,
                Location = new Point(320, 372),
                ForeColor = Color.FromArgb(215, 215, 222),
            };

            // Status + Progress + Log
            _lblStatus = new Label
            {
                Text = "Ready to install or update.",
                Location = new Point(18, 404),
                Size = new Size(604, 20),
                ForeColor = Color.FromArgb(210, 225, 240),
            };

            _progressBar = new ProgressBar
            {
                Location = new Point(18, 428),
                Size = new Size(604, 14),
                Minimum = 0,
                Maximum = 100,
                Style = ProgressBarStyle.Continuous,
            };

            _txtLog = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Location = new Point(18, 450),
                Size = new Size(604, 108),
                BackColor = Color.FromArgb(18, 18, 20),
                ForeColor = Color.FromArgb(205, 215, 220),
                BorderStyle = BorderStyle.FixedSingle,
                Font = new Font("Consolas", 8.5f),
            };

            // Footer buttons
            _btnInstall = new Button
            {
                Text = "Install / Update",
                Size = new Size(146, 34),
                Location = new Point(370, 568),
                BackColor = Color.FromArgb(14, 99, 156),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Font = new Font("Segoe UI", 9.5f, FontStyle.Bold),
            };
            _btnInstall.FlatAppearance.BorderSize = 0;
            _btnInstall.Click += OnInstallClick;

            _btnForceNow = new Button
            {
                Text = "Force Now",
                Size = new Size(110, 34),
                Location = new Point(250, 568),
                BackColor = Color.FromArgb(170, 52, 48),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
                Visible = false,
            };
            _btnForceNow.FlatAppearance.BorderSize = 0;
            _btnForceNow.Click += (s, e) =>
            {
                _forceRequested = true;
                _btnForceNow.Enabled = false;
                AppendLog("Force update requested — terminating running Vexil processes…");
            };

            _btnCancel = new Button
            {
                Text = "Close",
                Size = new Size(96, 34),
                Location = new Point(526, 568),
                BackColor = Color.FromArgb(58, 58, 64),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
            };
            _btnCancel.FlatAppearance.BorderSize = 0;
            _btnCancel.Click += (s, e) =>
            {
                if (_isRunning)
                {
                    _cts?.Cancel();
                    _btnCancel.Enabled = false;
                    AppendLog("Cancelling…");
                }
                else
                {
                    Close();
                }
            };

            Controls.AddRange(new Control[]
            {
                header, compGroup, _chkStartMenu, _chkStartup,
                _lblStatus, _progressBar, _txtLog, _btnForceNow, _btnInstall, _btnCancel,
            });
        }

        private void RefreshDetection()
        {
            var installDir = _txtInstallDir.Text.Trim();
            if (string.IsNullOrWhiteSpace(installDir)) return;

            Task.Run(() =>
            {
                var engine = new InstallerEngine(installDir, _storageDir);
                return engine.DetectEnvironment();
            }).ContinueWith(t =>
            {
                if (IsDisposed || t.IsFaulted) return;
                var env = t.Result;
                BeginInvoke((Action)(() =>
                {
                    _lblServiceStatus.Text = env.ServiceInstalledVersion != null
                        ? $"Installed: v{env.ServiceInstalledVersion}  →  v{PayloadMeta.Version}"
                        : $"Not installed  →  v{PayloadMeta.Version}";
                    _chkService.Enabled = env.HasHelperPayload;

                    if (env.VsCodeCliPath != null && env.HasVsCodePayload)
                    {
                        _lblVsCodeStatus.Text = env.VsCodeInstalledVersion != null
                            ? $"Installed: v{env.VsCodeInstalledVersion}  →  v{PayloadMeta.Version}"
                            : $"VS Code detected (not installed)  →  v{PayloadMeta.Version}";
                        _chkVsCode.Enabled = true;
                    }
                    else
                    {
                        _lblVsCodeStatus.Text = env.VsCodeCliPath == null
                            ? "VS Code CLI (`code`) not detected on this system."
                            : "VS Code extension payload not bundled.";
                        _chkVsCode.Checked = false;
                        _chkVsCode.Enabled = false;
                    }

                    if (env.Vs2026InstallerPath != null && env.HasVs2026Payload)
                    {
                        var editions = string.Join(", ", env.Vs2026Editions);
                        _lblVs2026Status.Text = env.Vs2026InstalledVersion != null
                            ? $"{editions} · Installed: v{env.Vs2026InstalledVersion}  →  v{PayloadMeta.Version}"
                            : $"{editions} · Not installed  →  v{PayloadMeta.Version}";
                        _chkVs2026.Enabled = true;
                    }
                    else
                    {
                        _lblVs2026Status.Text = env.Vs2026InstallerPath == null
                            ? "Visual Studio 2026 (18.x) was not detected on this system."
                            : "Visual Studio 2026 extension payload not bundled.";
                        _chkVs2026.Checked = false;
                        _chkVs2026.Enabled = false;
                    }

                    if (env.Vs2022InstallerPath != null && env.HasVs2022Payload)
                    {
                        var editions = string.Join(", ", env.Vs2022Editions);
                        _lblVs2022Status.Text = env.Vs2022InstalledVersion != null
                            ? $"{editions} · Installed: v{env.Vs2022InstalledVersion}  →  v{PayloadMeta.Version}"
                            : $"{editions} · Not installed  →  v{PayloadMeta.Version}";
                        _chkVs2022.Enabled = true;
                    }
                    else
                    {
                        _lblVs2022Status.Text = env.Vs2022InstallerPath == null
                            ? "Visual Studio 2022 was not detected on this system."
                            : "Visual Studio 2022 extension payload not bundled.";
                        _chkVs2022.Checked = false;
                        _chkVs2022.Enabled = false;
                    }

                    if (env.NodePath == null)
                    {
                        AppendLog("NOTE: Node.js 20+ was not found on PATH. The Vexil service requires Node.js 20+ to run.");
                    }
                }));
            });
        }

        private async void OnInstallClick(object sender, EventArgs e)
        {
            if (_completed)
            {
                Close();
                return;
            }
            if (_isRunning) return;

            var plan = new InstallPlan
            {
                InstallService = _chkService.Checked,
                InstallVsCode = _chkVsCode.Checked,
                InstallVs2026 = _chkVs2026.Checked,
                InstallVs2022 = _chkVs2022.Checked,
                CreateStartMenuShortcut = _chkStartMenu.Checked,
                StartOnSignIn = _chkStartup.Checked,
                LaunchTrayAfterInstall = false,
            };

            if (!plan.InstallService && !plan.InstallVsCode && !plan.InstallVs2026 && !plan.InstallVs2022)
            {
                MessageBox.Show(this, "Select at least one component to install or update.", "Vexil Setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
                return;
            }

            SetRunningState(true);
            _txtLog.Clear();
            _progressBar.Value = 0;
            _forceRequested = false;
            _cts = new CancellationTokenSource();

            var engine = new InstallerEngine(_txtInstallDir.Text.Trim(), _storageDir);
            try
            {
                var result = await engine.ExecuteAsync(
                    plan,
                    PromptBusyResolutionAsync,
                    AppendLog,
                    UpdateProgress,
                    _cts.Token,
                    () => _forceRequested);

                if (result.Cancelled)
                {
                    ExitCode = 2;
                    _lblStatus.Text = "Cancelled.";
                    SetRunningState(false);
                    return;
                }

                ExitCode = result.Succeeded ? 0 : 1;
                _completed = result.Succeeded;
                _btnForceNow.Visible = false;
                _btnCancel.Enabled = true;
                _btnCancel.Text = "Close";
                _btnInstall.Enabled = true;
                _btnInstall.Text = "Finish";
                _isRunning = false;

                if (result.Warnings.Count > 0)
                {
                    MessageBox.Show(
                        this,
                        result.Summary + Environment.NewLine + Environment.NewLine +
                        "Warnings:" + Environment.NewLine + "• " + string.Join(Environment.NewLine + "• ", result.Warnings),
                        "Vexil Setup Completed with Warnings",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning);
                }
                else
                {
                    MessageBox.Show(
                        this,
                        result.Summary + Environment.NewLine + Environment.NewLine +
                        "Reload any open VS Code window or restart Visual Studio to pick up the updated extension.",
                        "Vexil Setup Complete",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Information);
                }

                RefreshDetection();
            }
            catch (OperationCanceledException)
            {
                ExitCode = 2;
                _lblStatus.Text = "Cancelled by user.";
                AppendLog("Operation cancelled.");
                SetRunningState(false);
            }
            catch (Exception ex)
            {
                ExitCode = 1;
                _lblStatus.Text = "Installation failed.";
                AppendLog($"ERROR: {ex.Message}");
                MessageBox.Show(this, ex.Message, "Vexil Setup Error", MessageBoxButtons.OK, MessageBoxIcon.Error);
                SetRunningState(false);
            }
            finally
            {
                _cts?.Dispose();
                _cts = null;
            }
        }

        private Task<BusyResolutionStrategy> PromptBusyResolutionAsync(
            List<WorkspaceSessionInfo> busySessions,
            CancellationToken ct)
        {
            if (_cliOptions.Force) return Task.FromResult(BusyResolutionStrategy.Force);
            if (_cliOptions.Wait) return Task.FromResult(BusyResolutionStrategy.WaitUntilIdle);

            var tcs = new TaskCompletionSource<BusyResolutionStrategy>();
            BeginInvoke((Action)(() =>
            {
                using (var dlg = new BusySessionsDialog(busySessions))
                {
                    dlg.ShowDialog(this);
                    tcs.TrySetResult(dlg.SelectedStrategy);
                }
            }));
            return tcs.Task;
        }

        private void SetRunningState(bool running)
        {
            _isRunning = running;
            _chkService.Enabled = !running;
            _chkVsCode.Enabled = !running;
            _chkVs2026.Enabled = !running;
            _chkVs2022.Enabled = !running;
            _chkStartMenu.Enabled = !running;
            _chkStartup.Enabled = !running;
            _txtInstallDir.Enabled = !running;
            _btnBrowse.Enabled = !running;
            _btnInstall.Enabled = !running;
            _btnCancel.Enabled = true;
            _btnCancel.Text = running ? "Cancel" : "Close";
            _btnForceNow.Visible = false;
            _btnForceNow.Enabled = true;
        }

        private void UpdateProgress(InstallProgress p)
        {
            if (IsDisposed) return;
            BeginInvoke((Action)(() =>
            {
                _progressBar.Value = Math.Max(0, Math.Min(100, p.Percent));
                _lblStatus.Text = p.Status;
                _btnForceNow.Visible = p.IsWaitingForIdle;
                _btnForceNow.Enabled = p.IsWaitingForIdle && !_forceRequested;
            }));
        }

        private void AppendLog(string line)
        {
            if (IsDisposed) return;
            BeginInvoke((Action)(() =>
            {
                _txtLog.AppendText($"[{DateTime.Now:HH:mm:ss}] {line}{Environment.NewLine}");
            }));
        }
    }
}
