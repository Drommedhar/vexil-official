using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using EnvDTE;
using EnvDTE80;
using Microsoft.VisualStudio.Shell;
using Microsoft.Win32;
using Newtonsoft.Json.Linq;

namespace Vexil.VisualStudio.Services
{
    public sealed class VexilHostBridge : IDisposable
    {
        private static readonly Regex DataUrlRegex = new Regex("^data:([^;]+);base64,(.+)$", RegexOptions.Compiled);
        private static readonly HashSet<string> ImageExts = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".png", ".jpg", ".jpeg", ".webp", ".gif"
        };

        private readonly VexilPackage _package;
        private readonly VexilHelperClient _client;
        private readonly string _attachmentsDir;
        private readonly string _diffsDir;
        private readonly object _cacheLock = new object();

        private Action<JObject> _postToWebview;
        private List<WorkspaceFileItem> _cachedFiles;
        private DateTime _cachedAtUtc = DateTime.MinValue;
        private string _cachedWorkspaceKey;

        public VexilHostBridge(VexilPackage package, string bundleDir)
        {
            _package = package ?? throw new ArgumentNullException(nameof(package));
            var storageDir = VexilHelperClient.DefaultStorageDir();
            _attachmentsDir = Path.Combine(storageDir, "attachments");
            _diffsDir = Path.Combine(storageDir, "vs-diffs");

            _client = new VexilHelperClient(
                bundleDir,
                storageDir,
                HandleHelperEvent,
                HandleDisconnected);
        }

        public string WorkspaceRoot => _client.WorkspaceRoot;

        public void SetWebviewPoster(Action<JObject> poster)
        {
            _postToWebview = poster;
            _client.SetSubscribed(poster != null);
        }

        public void SetVisible(bool visible)
        {
            _client.SetSubscribed(visible);
        }

        public void SetWorkspace(string workspaceRoot)
        {
            InvalidateFileCache();
            _client.SetWorkspace(workspaceRoot);
        }

        public void StartHelper()
        {
            _client.Start();
        }

        public void RefreshUsage()
        {
            _ = SendToHelperSafeAsync(new JObject
            {
                ["type"] = "refresh_usage",
                ["allowProbe"] = false,
            });
        }

        public async Task OpenMemoryIndexAsync()
        {
            var root = _client.WorkspaceRoot;
            if (string.IsNullOrWhiteSpace(root))
            {
                Toast("warning", "Open a solution or folder in Visual Studio first.");
                return;
            }
            var indexPath = Path.Combine(root, ".vexil", "memory", "INDEX.md");
            if (!File.Exists(indexPath))
            {
                Toast("info", $"Shared memory index not created yet ({indexPath}).");
                return;
            }
            await OpenFileInVsAsync(indexPath);
        }

        public void InvalidateFileCache()
        {
            lock (_cacheLock)
            {
                _cachedFiles = null;
                _cachedAtUtc = DateTime.MinValue;
            }
        }

        public async Task HandleWebviewMessageAsync(JObject msg)
        {
            if (msg == null) return;
            var type = msg["type"]?.Value<string>();
            if (string.IsNullOrEmpty(type)) return;

            try
            {
                switch (type)
                {
                    case "memory_open_file":
                    {
                        var absPath = msg["absolutePath"]?.Value<string>();
                        if (!string.IsNullOrWhiteSpace(absPath))
                        {
                            await OpenFileInVsAsync(absPath);
                        }
                        return;
                    }

                    case "open_attachment":
                    {
                        var filePath = msg["path"]?.Value<string>();
                        if (!string.IsNullOrWhiteSpace(filePath))
                        {
                            await OpenFileInVsAsync(filePath);
                        }
                        return;
                    }

                    case "reveal_in_explorer":
                    {
                        var targetPath = msg["path"]?.Value<string>();
                        if (!string.IsNullOrWhiteSpace(targetPath))
                        {
                            await RevealInExplorerAsync(targetPath);
                        }
                        return;
                    }

                    case "run_login_in_terminal":
                    {
                        var provider = msg["provider"]?.Value<string>() ?? "";
                        LaunchLoginTerminal(provider);
                        return;
                    }

                    case "search_workspace_files":
                    {
                        var query = msg["query"]?.Value<string>() ?? "";
                        var requestId = msg["requestId"]?.Value<string>() ?? "";
                        await HandleSearchWorkspaceFilesAsync(query, requestId);
                        return;
                    }

                    case "attach_by_path":
                    {
                        var filePath = msg["path"]?.Value<string>() ?? "";
                        var target = msg["target"]?.Value<string>() ?? "composer";
                        if (!string.IsNullOrWhiteSpace(filePath))
                        {
                            var folders = await GetWorkspaceFoldersAsync();
                            var att = BuildAttachmentFromPath(filePath, folders);
                            PostAttachmentsAdded(target, new[] { att });
                        }
                        return;
                    }

                    case "pick_attachments":
                    {
                        var source = msg["source"]?.Value<string>() ?? "external";
                        var target = msg["target"]?.Value<string>() ?? "composer";
                        await HandlePickAttachmentsAsync(source, target);
                        return;
                    }

                    case "save_pasted_image":
                    {
                        await HandleSavePastedImageAsync(msg);
                        return;
                    }

                    default:
                        await _client.SendAsync(msg);
                        return;
                }
            }
            catch (Exception ex)
            {
                Toast("error", ex.Message);
            }
        }

        private void HandleHelperEvent(JObject ev)
        {
            var type = ev["type"]?.Value<string>();
            if (string.Equals(type, "diff", StringComparison.Ordinal))
            {
                var content = ev["content"]?.Value<string>() ?? "";
                _ = OpenDiffInVsAsync(content);
                return;
            }
            if (string.Equals(type, "preference", StringComparison.Ordinal) ||
                string.Equals(type, "status", StringComparison.Ordinal))
            {
                return;
            }
            _postToWebview?.Invoke(ev);
        }

        private void HandleDisconnected(bool stopped)
        {
            if (stopped)
            {
                Toast("info", "Vexil helper stopped. Use Extensions → Vexil → Start / Reconnect Helper.");
            }
        }

        private async Task SendToHelperSafeAsync(JObject msg)
        {
            try
            {
                await _client.SendAsync(msg);
            }
            catch (Exception ex)
            {
                Toast("error", ex.Message);
            }
        }

        private async Task HandleSearchWorkspaceFilesAsync(string query, string requestId)
        {
            var folders = await GetWorkspaceFoldersAsync();
            var workspaceKey = string.Join("|", folders.Select(f => f.RootPath));

            List<WorkspaceFileItem> allFiles;
            lock (_cacheLock)
            {
                if (_cachedFiles != null &&
                    string.Equals(_cachedWorkspaceKey, workspaceKey, StringComparison.OrdinalIgnoreCase) &&
                    (DateTime.UtcNow - _cachedAtUtc).TotalSeconds <= 20)
                {
                    allFiles = _cachedFiles;
                }
                else
                {
                    allFiles = null;
                }
            }

            if (allFiles == null)
            {
                allFiles = await Task.Run(() => WorkspaceFileScanner.Collect(folders));
                lock (_cacheLock)
                {
                    _cachedFiles = allFiles;
                    _cachedWorkspaceKey = workspaceKey;
                    _cachedAtUtc = DateTime.UtcNow;
                }
            }

            var ranked = WorkspaceFileScanner.FilterAndRank(allFiles, query, 20);
            var items = new JArray();
            foreach (var item in ranked)
            {
                items.Add(new JObject
                {
                    ["relativePath"] = item.RelativePath,
                    ["absolutePath"] = item.AbsolutePath,
                    ["basename"] = item.Basename,
                    ["isImage"] = item.IsImage,
                });
            }

            _postToWebview?.Invoke(new JObject
            {
                ["type"] = "workspace_file_suggestions",
                ["requestId"] = requestId,
                ["items"] = items,
            });
        }

        private async Task HandlePickAttachmentsAsync(string source, string target)
        {
            var folders = await GetWorkspaceFoldersAsync();

            if (string.Equals(source, "active_editor", StringComparison.Ordinal))
            {
                await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
                var dte = await _package.GetServiceAsync(typeof(DTE)) as DTE2;
                var doc = dte?.ActiveDocument;
                if (doc == null || string.IsNullOrWhiteSpace(doc.FullName) || !File.Exists(doc.FullName))
                {
                    Toast("warning", "No active file editor in Visual Studio to attach.");
                    return;
                }

                string lineRange = null;
                if (doc.Selection is TextSelection sel && !sel.IsEmpty)
                {
                    var top = sel.TopLine;
                    var bottom = sel.BottomLine;
                    lineRange = $"L{top}-L{bottom}";
                }

                var att = BuildAttachmentFromPath(doc.FullName, folders, lineRange);
                PostAttachmentsAdded(target, new[] { att });
                return;
            }

            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            var initialDir = string.Equals(source, "workspace", StringComparison.Ordinal)
                ? (_client.WorkspaceRoot ?? folders.FirstOrDefault()?.RootPath)
                : null;

            var dialog = new OpenFileDialog
            {
                Multiselect = true,
                CheckFileExists = true,
                Title = string.Equals(source, "workspace", StringComparison.Ordinal)
                    ? "Attach Workspace File(s)"
                    : "Attach File(s)",
            };
            if (!string.IsNullOrWhiteSpace(initialDir) && Directory.Exists(initialDir))
            {
                dialog.InitialDirectory = initialDir;
            }

            if (dialog.ShowDialog() == true && dialog.FileNames.Length > 0)
            {
                var list = dialog.FileNames.Select(f => BuildAttachmentFromPath(f, folders)).ToArray();
                PostAttachmentsAdded(target, list);
            }
        }

        private async Task HandleSavePastedImageAsync(JObject msg)
        {
            var dataUrl = msg["dataUrl"]?.Value<string>() ?? "";
            var target = msg["target"]?.Value<string>() ?? "composer";
            var match = DataUrlRegex.Match(dataUrl);
            if (!match.Success)
            {
                Toast("error", "Invalid pasted image payload.");
                return;
            }

            var mimeType = msg["mimeType"]?.Value<string>();
            if (string.IsNullOrWhiteSpace(mimeType)) mimeType = match.Groups[1].Value;
            if (string.IsNullOrWhiteSpace(mimeType)) mimeType = "image/png";

            var ext = mimeType.IndexOf("jpeg", StringComparison.OrdinalIgnoreCase) >= 0 ||
                      mimeType.IndexOf("jpg", StringComparison.OrdinalIgnoreCase) >= 0
                ? "jpg"
                : mimeType.IndexOf("webp", StringComparison.OrdinalIgnoreCase) >= 0
                    ? "webp"
                    : mimeType.IndexOf("gif", StringComparison.OrdinalIgnoreCase) >= 0
                        ? "gif"
                        : "png";

            Directory.CreateDirectory(_attachmentsDir);
            var stamp = $"{DateTime.UtcNow:HH-mm-ss}-{RandomHex(4)}";
            var rawFilename = msg["filename"]?.Value<string>();
            var cleanedName = !string.IsNullOrWhiteSpace(rawFilename)
                ? Regex.Replace(rawFilename.Trim(), "[^a-zA-Z0-9._-]", "_")
                : null;
            var rawStem = !string.IsNullOrWhiteSpace(cleanedName)
                ? Path.GetFileNameWithoutExtension(cleanedName)
                : "screenshot";
            if (string.IsNullOrWhiteSpace(rawStem)) rawStem = "image";
            var isGenericName = Regex.IsMatch(rawStem, "^(image|blob|paste|pasted|clipboard|screenshot)$", RegexOptions.IgnoreCase);
            var uniqueFileName = $"{rawStem}-{stamp}.{ext}";
            var label = !string.IsNullOrWhiteSpace(cleanedName) && !isGenericName ? cleanedName : uniqueFileName;
            var fullPath = Path.Combine(_attachmentsDir, uniqueFileName);
            var bytes = Convert.FromBase64String(match.Groups[2].Value);

            await Task.Run(() => File.WriteAllBytes(fullPath, bytes));

            var att = new JObject
            {
                ["id"] = $"att-{RandomHex(4)}",
                ["kind"] = "image",
                ["label"] = label,
                ["path"] = fullPath,
                ["mimeType"] = mimeType,
                ["sizeBytes"] = bytes.Length,
            };
            if (dataUrl.Length <= 350_000)
            {
                att["previewDataUrl"] = dataUrl;
            }

            PostAttachmentsAdded(target, new[] { att });
        }

        private JObject BuildAttachmentFromPath(
            string fsPath,
            IReadOnlyList<WorkspaceFolderInfo> folders,
            string lineRange = null)
        {
            var abs = Path.GetFullPath(fsPath);
            var ext = Path.GetExtension(abs);
            var isImage = ImageExts.Contains(ext);
            var (insideWorkspace, relLabel) = WorkspaceFileScanner.ResolveAttachmentLabel(abs, folders);

            string mimeType = null;
            if (isImage)
            {
                mimeType = ext.Equals(".jpg", StringComparison.OrdinalIgnoreCase) ||
                           ext.Equals(".jpeg", StringComparison.OrdinalIgnoreCase)
                    ? "image/jpeg"
                    : ext.Equals(".webp", StringComparison.OrdinalIgnoreCase)
                        ? "image/webp"
                        : ext.Equals(".gif", StringComparison.OrdinalIgnoreCase)
                            ? "image/gif"
                            : "image/png";
            }

            long? sizeBytes = null;
            string previewDataUrl = null;
            try
            {
                var info = new FileInfo(abs);
                if (info.Exists)
                {
                    sizeBytes = info.Length;
                    if (isImage && info.Length <= 250_000)
                    {
                        var bytes = File.ReadAllBytes(abs);
                        previewDataUrl = $"data:{mimeType};base64,{Convert.ToBase64String(bytes)}";
                    }
                }
            }
            catch (Exception ex) when (ex is IOException || ex is UnauthorizedAccessException)
            {
                Trace.TraceWarning("Could not read attachment metadata or preview for {0}: {1}", abs, ex.Message);
            }

            var att = new JObject
            {
                ["id"] = $"att-{RandomHex(4)}",
                ["kind"] = isImage ? "image" : insideWorkspace ? "workspace_file" : "external_file",
                ["label"] = string.IsNullOrEmpty(lineRange) ? relLabel : $"{relLabel} ({lineRange})",
                ["path"] = abs,
            };
            if (mimeType != null) att["mimeType"] = mimeType;
            if (lineRange != null) att["lineRange"] = lineRange;
            if (previewDataUrl != null) att["previewDataUrl"] = previewDataUrl;
            if (sizeBytes.HasValue) att["sizeBytes"] = sizeBytes.Value;
            return att;
        }

        private void PostAttachmentsAdded(string target, IEnumerable<JObject> attachments)
        {
            _postToWebview?.Invoke(new JObject
            {
                ["type"] = "attachments_added",
                ["target"] = target,
                ["attachments"] = new JArray(attachments),
            });
        }

        private async Task<List<WorkspaceFolderInfo>> GetWorkspaceFoldersAsync()
        {
            var dirs = await _package.GetActiveWorkspaceFoldersAsync();
            var list = new List<WorkspaceFolderInfo>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var dir in dirs)
            {
                if (string.IsNullOrWhiteSpace(dir) || !Directory.Exists(dir)) continue;
                var full = Path.GetFullPath(dir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (!seen.Add(full)) continue;
                list.Add(new WorkspaceFolderInfo
                {
                    Name = Path.GetFileName(full),
                    RootPath = full,
                });
            }

            if (list.Count == 0 && !string.IsNullOrWhiteSpace(_client.WorkspaceRoot) && Directory.Exists(_client.WorkspaceRoot))
            {
                var full = Path.GetFullPath(_client.WorkspaceRoot).TrimEnd(Path.DirectorySeparatorChar);
                list.Add(new WorkspaceFolderInfo
                {
                    Name = Path.GetFileName(full),
                    RootPath = full,
                });
            }

            return list;
        }

        private static IEnumerable<string> WorkspaceLinkCandidates(string path, List<WorkspaceFolderInfo> folders)
        {
            var parts = path.Replace('/', '\\').Split(new[] { '\\' }, StringSplitOptions.RemoveEmptyEntries);
            var start = 0;
            while (start < parts.Length && parts[start] == ".") start++;
            if (start + 1 < parts.Length)
            {
                var relative = Path.Combine(parts.Skip(start + 1).ToArray());
                foreach (var folder in folders.Where(f => string.Equals(f.Name, parts[start], StringComparison.OrdinalIgnoreCase)))
                {
                    yield return Path.GetFullPath(Path.Combine(folder.RootPath, relative));
                }
            }
            foreach (var folder in folders)
            {
                yield return Path.GetFullPath(Path.Combine(folder.RootPath, path));
            }
        }

        private async Task RevealInExplorerAsync(string rawPath)
        {
            var cleaned = rawPath.Trim();
            if (cleaned.StartsWith("file:///", StringComparison.OrdinalIgnoreCase))
            {
                cleaned = Uri.UnescapeDataString(cleaned.Substring("file:///".Length));
            }
            cleaned = System.Text.RegularExpressions.Regex.Replace(
                cleaned,
                @"(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$",
                "",
                System.Text.RegularExpressions.RegexOptions.IgnoreCase);
            if (string.IsNullOrWhiteSpace(cleaned)) return;

            var candidates = new List<string>();
            if (Path.IsPathRooted(cleaned))
            {
                candidates.Add(Path.GetFullPath(cleaned));
            }
            else
            {
                var folders = await GetWorkspaceFoldersAsync();
                candidates.AddRange(WorkspaceLinkCandidates(cleaned, folders));
                if (!string.IsNullOrWhiteSpace(_client.WorkspaceRoot))
                {
                    candidates.Add(Path.GetFullPath(Path.Combine(_client.WorkspaceRoot, cleaned)));
                    candidates.Add(Path.GetFullPath(Path.Combine(_client.WorkspaceRoot, ".vexil", "memory", cleaned)));
                    candidates.Add(Path.GetFullPath(Path.Combine(_client.WorkspaceRoot, ".vexil", "memory", "handoffs", cleaned)));
                }
            }

            string resolved = null;
            bool isDir = false;
            foreach (var cand in candidates)
            {
                if (Directory.Exists(cand))
                {
                    resolved = cand;
                    isDir = true;
                    break;
                }
                if (File.Exists(cand))
                {
                    resolved = cand;
                    isDir = false;
                    break;
                }
            }

            if (resolved == null)
            {
                foreach (var cand in candidates)
                {
                    var parent = Path.GetDirectoryName(cand);
                    if (!string.IsNullOrEmpty(parent) && Directory.Exists(parent))
                    {
                        resolved = parent;
                        isDir = true;
                        break;
                    }
                }
            }

            if (resolved == null)
            {
                Toast("warning", $"Path not found on disk: {cleaned}");
                return;
            }

            var args = isDir ? $"\"{resolved}\"" : $"/select,\"{resolved}\"";
            System.Diagnostics.Process.Start(new ProcessStartInfo
            {
                FileName = "explorer.exe",
                Arguments = args,
                UseShellExecute = true,
            });
        }

        private async Task OpenFileInVsAsync(string filePath)
        {
            await ThreadHelper.JoinableTaskFactory.SwitchToMainThreadAsync();
            if (!File.Exists(filePath))
            {
                Toast("warning", $"File not found: {filePath}");
                return;
            }
            VsShellUtilities.OpenDocument(_package, filePath);
        }

        private async Task OpenDiffInVsAsync(string diffContent)
        {
            Directory.CreateDirectory(_diffsDir);
            var diffPath = Path.Combine(_diffsDir, $"worktree-{DateTime.UtcNow:HHmmss}-{RandomHex(2)}.diff");
            await Task.Run(() => File.WriteAllText(diffPath, diffContent));
            await OpenFileInVsAsync(diffPath);
        }

        private void LaunchLoginTerminal(string provider)
        {
            string cmd;
            switch (provider)
            {
                case "codex":
                    cmd = "codex login";
                    break;
                case "claude":
                    cmd = "claude auth login";
                    break;
                case "antigravity":
                    cmd = "agy login";
                    break;
                case "lmstudio":
                    cmd = "lms server start";
                    break;
                default:
                    Toast("warning", $"Unknown provider: {provider}");
                    return;
            }

            var workDir = _client.WorkspaceRoot ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            System.Diagnostics.Process.Start(new ProcessStartInfo
            {
                FileName = "powershell.exe",
                Arguments = $"-NoExit -Command \"{cmd}\"",
                WorkingDirectory = Directory.Exists(workDir) ? workDir : Environment.CurrentDirectory,
                UseShellExecute = true,
            });
        }

        private void Toast(string level, string message)
        {
            _postToWebview?.Invoke(new JObject
            {
                ["type"] = "toast",
                ["level"] = level,
                ["message"] = message,
            });
        }

        private static string RandomHex(int byteCount)
        {
            var bytes = new byte[byteCount];
            using (var rng = RandomNumberGenerator.Create())
            {
                rng.GetBytes(bytes);
            }
            return BitConverter.ToString(bytes).Replace("-", "").ToLowerInvariant();
        }

        public void Dispose()
        {
            _client.Dispose();
        }
    }
}
