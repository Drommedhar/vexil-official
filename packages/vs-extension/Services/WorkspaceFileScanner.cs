using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;

namespace Vexil.VisualStudio.Services
{
    public sealed class WorkspaceFileItem
    {
        public string RelativePath { get; set; }
        public string AbsolutePath { get; set; }
        public string Basename { get; set; }
        public bool IsImage { get; set; }
    }

    public sealed class WorkspaceFolderInfo
    {
        public string Name { get; set; }
        public string RootPath { get; set; }
    }

    public static class WorkspaceFileScanner
    {
        private static readonly HashSet<string> ImageExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".png", ".jpg", ".jpeg", ".webp", ".gif"
        };

        private static readonly HashSet<string> SkippedDirNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".git", ".hg", ".svn", ".vs", "node_modules", ".pnpm-store", ".venv",
            "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox",
            ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".gradle",
            ".cache", "Pods", "DerivedData"
        };

        private static readonly HashSet<string> SkippedRelativePaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".vexil/worktrees", ".drommedhar/worktrees"
        };

        public static List<WorkspaceFileItem> Collect(
            IReadOnlyList<WorkspaceFolderInfo> folders,
            int maxFilesPerFolder = 25000)
        {
            var results = new List<WorkspaceFileItem>();
            if (folders == null || folders.Count == 0) return results;

            var includePrefix = folders.Count > 1;
            var seenFiles = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            foreach (var folder in folders)
            {
                if (string.IsNullOrWhiteSpace(folder?.RootPath) || !Directory.Exists(folder.RootPath))
                {
                    continue;
                }

                var rootFull = Path.GetFullPath(folder.RootPath);
                var queue = new Queue<(string AbsDir, string RelDir)>();
                var visitedDirs = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { rootFull };
                queue.Enqueue((rootFull, ""));
                var folderCount = 0;

                while (queue.Count > 0 && folderCount < maxFilesPerFolder)
                {
                    var (absDir, relDir) = queue.Dequeue();

                    IEnumerable<string> files;
                    try
                    {
                        files = Directory.EnumerateFiles(absDir);
                    }
                    catch
                    {
                        files = Array.Empty<string>();
                    }

                    foreach (var filePath in files)
                    {
                        if (folderCount >= maxFilesPerFolder) break;
                        var full = Path.GetFullPath(filePath);
                        if (!seenFiles.Add(full)) continue;

                        var baseName = Path.GetFileName(full);
                        var relPosix = string.IsNullOrEmpty(relDir) ? baseName : $"{relDir}/{baseName}";
                        var displayRel = includePrefix ? $"{folder.Name}/{relPosix}" : relPosix;

                        results.Add(new WorkspaceFileItem
                        {
                            RelativePath = displayRel,
                            AbsolutePath = full,
                            Basename = baseName,
                            IsImage = ImageExtensions.Contains(Path.GetExtension(baseName)),
                        });
                        folderCount++;
                    }

                    IEnumerable<string> subDirs;
                    try
                    {
                        subDirs = Directory.EnumerateDirectories(absDir);
                    }
                    catch
                    {
                        subDirs = Array.Empty<string>();
                    }

                    foreach (var subDir in subDirs)
                    {
                        var dirName = Path.GetFileName(subDir);
                        var relSub = string.IsNullOrEmpty(relDir) ? dirName : $"{relDir}/{dirName}";
                        if (SkippedDirNames.Contains(dirName) || SkippedRelativePaths.Contains(relSub))
                        {
                            continue;
                        }
                        var fullSub = Path.GetFullPath(subDir);
                        if (visitedDirs.Add(fullSub))
                        {
                            queue.Enqueue((fullSub, relSub));
                        }
                    }
                }
            }

            results.Sort((a, b) => string.Compare(a.RelativePath, b.RelativePath, StringComparison.OrdinalIgnoreCase));
            return results;
        }

        public static List<WorkspaceFileItem> FilterAndRank(
            IReadOnlyList<WorkspaceFileItem> files,
            string query,
            int limit = 20)
        {
            var q = (query ?? "").Trim().Replace('\\', '/');
            if (q.StartsWith("./", StringComparison.Ordinal))
            {
                q = q.Substring(2);
            }
            q = q.ToLowerInvariant();

            if (string.IsNullOrEmpty(q))
            {
                return files
                    .OrderBy(f => CountSlashes(f.RelativePath))
                    .ThenBy(f => f.RelativePath, StringComparer.OrdinalIgnoreCase)
                    .Take(limit)
                    .ToList();
            }

            var scored = new List<(WorkspaceFileItem Item, int Score)>();
            foreach (var item in files)
            {
                var rel = item.RelativePath.ToLowerInvariant();
                var baseName = item.Basename.ToLowerInvariant();
                var score = 0;

                if (rel == q) score = 120;
                else if (baseName == q) score = 110;
                else if (rel.EndsWith("/" + q, StringComparison.Ordinal)) score = 100;
                else if (baseName.StartsWith(q, StringComparison.Ordinal)) score = 90;
                else if (rel.StartsWith(q, StringComparison.Ordinal)) score = 85;
                else if (rel.Contains("/" + q)) score = 75;
                else if (baseName.Contains(q)) score = 70;
                else if (rel.Contains(q)) score = 55;
                else if (IsSubsequence(q, baseName)) score = 40;
                else if (IsSubsequence(q, rel)) score = 25;

                if (score > 0)
                {
                    scored.Add((item, score));
                }
            }

            return scored
                .OrderByDescending(x => x.Score)
                .ThenBy(x => x.Item.RelativePath.Length)
                .ThenBy(x => x.Item.RelativePath, StringComparer.OrdinalIgnoreCase)
                .Take(limit)
                .Select(x => x.Item)
                .ToList();
        }

        public static (bool InsideWorkspace, string Label) ResolveAttachmentLabel(
            string fsPath,
            IReadOnlyList<WorkspaceFolderInfo> folders)
        {
            var abs = Path.GetFullPath(fsPath);
            var multiRoot = folders != null && folders.Count > 1;

            if (folders != null)
            {
                foreach (var folder in folders)
                {
                    if (string.IsNullOrWhiteSpace(folder?.RootPath)) continue;
                    var root = Path.GetFullPath(folder.RootPath).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                    var prefix = root + Path.DirectorySeparatorChar;
                    if (abs.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                    {
                        var rel = abs.Substring(prefix.Length).Replace('\\', '/');
                        return (true, multiRoot ? $"{folder.Name}/{rel}" : rel);
                    }
                }
            }

            return (false, Path.GetFileName(abs));
        }

        private static int CountSlashes(string s)
        {
            var c = 0;
            for (var i = 0; i < s.Length; i++)
            {
                if (s[i] == '/') c++;
            }
            return c;
        }

        private static bool IsSubsequence(string needle, string haystack)
        {
            var ni = 0;
            for (var hi = 0; hi < haystack.Length && ni < needle.Length; hi++)
            {
                if (haystack[hi] == needle[ni]) ni++;
            }
            return ni == needle.Length;
        }
    }
}
