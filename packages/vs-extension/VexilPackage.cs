using System;
using System.Collections.Generic;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using EnvDTE;
using EnvDTE80;
using Microsoft.VisualStudio;
using Microsoft.VisualStudio.Shell;
using Microsoft.VisualStudio.Shell.Events;
using Microsoft.VisualStudio.Shell.Interop;
using Vexil.VisualStudio.Commands;
using Vexil.VisualStudio.Services;
using VsSolutionEvents = Microsoft.VisualStudio.Shell.Events.SolutionEvents;

namespace Vexil.VisualStudio
{
    [PackageRegistration(UseManagedResourcesOnly = true, AllowsBackgroundLoading = true)]
    [Guid(PackageGuidString)]
    [ProvideMenuResource("Menus.ctmenu", 1)]
    [ProvideBindingPath]
    [ProvideToolWindow(typeof(VexilToolWindow), Style = VsDockStyle.Tabbed, MultiInstances = false)]
    [ProvideAutoLoad(VSConstants.UICONTEXT.SolutionExists_string, PackageAutoLoadFlags.BackgroundLoad)]
    [ProvideAutoLoad(VSConstants.UICONTEXT.FolderOpened_string, PackageAutoLoadFlags.BackgroundLoad)]
    public sealed class VexilPackage : AsyncPackage
    {
        public const string PackageGuidString = "8b4c9e21-5f3a-4d8e-b712-9a6e4c01d52f";

        private VexilHostBridge _hostBridge;
        private VexilToolWindowControl _activeControl;

        public string ExtensionDirectory { get; private set; }
        public VexilHostBridge HostBridge => _hostBridge;

        protected override async Task InitializeAsync(
            CancellationToken cancellationToken,
            IProgress<ServiceProgressData> progress)
        {
            await base.InitializeAsync(cancellationToken, progress);

            ExtensionDirectory = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location)
                ?? AppDomain.CurrentDomain.BaseDirectory;
            var bundleDir = Path.Combine(ExtensionDirectory, "bundle");
            _hostBridge = new VexilHostBridge(this, bundleDir);

            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);

            await VexilCommands.InitializeAsync(this);

            VsSolutionEvents.OnAfterOpenSolution += OnSolutionChanged;
            VsSolutionEvents.OnAfterCloseSolution += OnSolutionChanged;
            VsSolutionEvents.OnAfterOpenFolder += OnFolderChanged;
            VsSolutionEvents.OnAfterCloseFolder += OnFolderChanged;
            VsSolutionEvents.OnAfterLoadProject += OnProjectChanged;
            VsSolutionEvents.OnBeforeUnloadProject += OnProjectChanged;

            try
            {
                await RefreshWorkspaceRootAsync();
            }
            catch (Exception ex)
            {
                VexilCommands.LogError($"Initial workspace refresh failed: {ex}");
            }
        }

        public void RegisterToolWindowControl(VexilToolWindowControl control)
        {
            _activeControl = control;
            if (!string.IsNullOrWhiteSpace(_hostBridge?.WorkspaceRoot))
            {
                control?.UpdateWorkspaceMapping(_hostBridge.WorkspaceRoot);
            }
        }

        public void UnregisterToolWindowControl(VexilToolWindowControl control)
        {
            if (ReferenceEquals(_activeControl, control))
            {
                _activeControl = null;
            }
        }

        public async Task OpenVexilToolWindowAsync(CancellationToken cancellationToken)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);

            var window = FindToolWindow(typeof(VexilToolWindow), 0, create: true);
            if (window?.Frame == null)
            {
                throw new InvalidOperationException("Visual Studio could not create the Vexil tool window.");
            }

            ErrorHandler.ThrowOnFailure(((IVsWindowFrame)window.Frame).Show());

            try
            {
                await RefreshWorkspaceRootAsync();
            }
            catch (Exception ex)
            {
                VexilCommands.LogError($"Workspace refresh on Open Vexil failed: {ex}");
            }

            _hostBridge?.StartHelper();
        }

        public async Task StartHelperAsync(CancellationToken cancellationToken)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            await RefreshWorkspaceRootAsync();
            _hostBridge?.StartHelper();
        }

        public void RefreshUsage()
        {
            _hostBridge?.RefreshUsage();
        }

        public async Task OpenMemoryIndexAsync(CancellationToken cancellationToken)
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync(cancellationToken);
            await RefreshWorkspaceRootAsync();
            if (_hostBridge != null)
            {
                await _hostBridge.OpenMemoryIndexAsync();
            }
        }

        public async Task<List<string>> GetActiveWorkspaceFoldersAsync()
        {
            await JoinableTaskFactory.SwitchToMainThreadAsync();
            var folders = new List<string>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            void AddFolder(string dir)
            {
                if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) return;
                var full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (seen.Add(full))
                {
                    folders.Add(full);
                }
            }

            var solutionObj = await GetServiceAsync(typeof(SVsSolution));
            if (solutionObj is IVsSolution solution &&
                ErrorHandler.Succeeded(solution.GetSolutionInfo(out var solDir, out var solFile, out _)))
            {
                if (!string.IsNullOrWhiteSpace(solDir))
                {
                    AddFolder(solDir);
                }
                else if (!string.IsNullOrWhiteSpace(solFile))
                {
                    AddFolder(Path.GetDirectoryName(solFile));
                }
            }

            var dteObj = await GetServiceAsync(typeof(DTE));
            var dte = dteObj as DTE2;
            if (dte != null && dte.Solution != null)
            {
                try
                {
                    if (!string.IsNullOrWhiteSpace(dte.Solution.FullName))
                    {
                        AddFolder(Path.GetDirectoryName(dte.Solution.FullName));
                    }

                    foreach (Project project in dte.Solution.Projects)
                    {
                        CollectProjectDirectories(project, AddFolder);
                    }
                }
                catch
                {
                    // Ignore transient DTE enumeration errors while solution loads
                }

                if (folders.Count == 0 && dte.ActiveDocument != null && !string.IsNullOrWhiteSpace(dte.ActiveDocument.FullName))
                {
                    AddFolder(Path.GetDirectoryName(dte.ActiveDocument.FullName));
                }
            }

            return folders;
        }

        private static void CollectProjectDirectories(Project project, Action<string> addFolder)
        {
            ThreadHelper.ThrowIfNotOnUIThread();
            if (project == null) return;

            try
            {
                if (project.Kind == ProjectKinds.vsProjectKindSolutionFolder && project.ProjectItems != null)
                {
                    foreach (ProjectItem item in project.ProjectItems)
                    {
                        if (item.SubProject != null)
                        {
                            CollectProjectDirectories(item.SubProject, addFolder);
                        }
                    }
                    return;
                }

                if (!string.IsNullOrWhiteSpace(project.FullName) && File.Exists(project.FullName))
                {
                    addFolder(Path.GetDirectoryName(project.FullName));
                }
            }
            catch
            {
                // Some virtual/unloaded projects throw on FullName
            }
        }

        private async Task RefreshWorkspaceRootAsync()
        {
            var folders = await GetActiveWorkspaceFoldersAsync();
            var primary = folders.Count > 0 ? folders[0] : null;
            _hostBridge?.SetWorkspace(primary);
            if (primary != null)
            {
                _activeControl?.UpdateWorkspaceMapping(primary);
            }
        }

        private void OnSolutionChanged(object sender, EventArgs e)
        {
            JoinableTaskFactory.RunAsync(RefreshWorkspaceRootAsync).FileAndForget("vexil/solutionChanged");
        }

        private void OnFolderChanged(object sender, FolderEventArgs e)
        {
            JoinableTaskFactory.RunAsync(RefreshWorkspaceRootAsync).FileAndForget("vexil/folderChanged");
        }

        private void OnProjectChanged(object sender, EventArgs e)
        {
            _hostBridge?.InvalidateFileCache();
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                VsSolutionEvents.OnAfterOpenSolution -= OnSolutionChanged;
                VsSolutionEvents.OnAfterCloseSolution -= OnSolutionChanged;
                VsSolutionEvents.OnAfterOpenFolder -= OnFolderChanged;
                VsSolutionEvents.OnAfterCloseFolder -= OnFolderChanged;
                VsSolutionEvents.OnAfterLoadProject -= OnProjectChanged;
                VsSolutionEvents.OnBeforeUnloadProject -= OnProjectChanged;
                _hostBridge?.Dispose();
                _hostBridge = null;
            }
            base.Dispose(disposing);
        }
    }
}
