using System;
using System.Drawing;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed class Agent {
    public string id { get; set; }
    public string role { get; set; }
    public string status { get; set; }
}

internal sealed class Health {
    public string workspace { get; set; }
    public int pid { get; set; }
    public int pending { get; set; }
    public int queued { get; set; }
    public bool busy { get; set; }
    public Agent[] agents { get; set; }
}

internal static class VexilTray {
    static readonly JavaScriptSerializer Json = new JavaScriptSerializer();

    static StreamWriter Commands;

    static void LaunchWorkspace(string[] args) {
        string workspace;
        if (args.Length == 0) {
            using (var picker = new FolderBrowserDialog {
                Description = "Start Vexil for a workspace", ShowNewFolderButton = false
            }) {
                if (picker.ShowDialog() != DialogResult.OK) return;
                workspace = picker.SelectedPath;
            }
        } else {
            workspace = Path.GetFullPath(args[0]);
        }
        if (!Directory.Exists(workspace)) throw new DirectoryNotFoundException(workspace);
        var cli = Path.Combine(Application.StartupPath, "vexil.js");
        var start = new ProcessStartInfo("node.exe", "\"" + cli + "\" start .") {
            WorkingDirectory = workspace,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true
        };
        using (var child = Process.Start(start)) {
            child.BeginOutputReadLine();
            var error = child.StandardError.ReadToEnd();
            child.WaitForExit();
            if (child.ExitCode != 0) throw new InvalidOperationException(error);
        }
    }

    static void LaunchDaemon() {
        var cli = Path.Combine(Application.StartupPath, "vexil.js");
        var start = new ProcessStartInfo("node.exe", "\"" + cli + "\" daemon") {
            WorkingDirectory = Application.StartupPath,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardError = true,
            RedirectStandardOutput = true
        };
        using (var child = Process.Start(start)) {
            child.BeginOutputReadLine();
            var error = child.StandardError.ReadToEnd();
            child.WaitForExit();
            if (child.ExitCode != 0) throw new InvalidOperationException(error);
        }
    }

    [STAThread]
    static void Main(string[] args) {
        if (args.Length == 1 && args[0] == "--daemon") {
            try {
                LaunchDaemon();
            } catch (Exception error) {
                MessageBox.Show(error.Message + "\nCheck that Node.js 20+ is on PATH.",
                    "Vexil service could not start", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return;
        }
        if (args.Length != 1 || args[0] != "--managed") {
            try {
                LaunchWorkspace(args);
            } catch (Exception error) {
                MessageBox.Show(error.Message + "\nCheck that Node.js 20+ is on PATH.",
                    "Vexil could not start", MessageBoxButtons.OK, MessageBoxIcon.Error);
            }
            return;
        }
        using (Commands = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true })
        using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
        using (var menu = new ContextMenuStrip())
        using (var logo = Icon.ExtractAssociatedIcon(Application.ExecutablePath))
        using (var pending = new Icon(typeof(VexilTray), "pending.ico"))
        using (var icon = new NotifyIcon { Text = "Vexil", Icon = logo, ContextMenuStrip = menu }) {
            var handle = menu.Handle;
            Task.Run(() => {
                try {
                    string line;
                    while ((line = input.ReadLine()) != null) {
                        var states = Json.Deserialize<Health[]>(line);
                        menu.BeginInvoke(new Action(() => {
                            icon.Visible = states.Length > 0;
                            icon.Icon = states.Any(state => state.pending > 0) ? pending : logo;
                            UpdateMenu(icon, menu, states);
                        }));
                    }
                } finally {
                    menu.BeginInvoke(new Action(Application.ExitThread));
                }
            });
            icon.Visible = true;
            Application.Run();
            icon.Visible = false;
        }
    }

    static void UpdateMenu(NotifyIcon icon, ContextMenuStrip menu, Health[] states) {
        while (menu.Items.Count > 0) menu.Items[0].Dispose();
        var summary = String.Format("Vexil | {0} active | {1} pending | {2} queued",
            states.Sum(s => s.agents.Length), states.Sum(s => s.pending), states.Sum(s => s.queued));
        icon.Text = summary.Substring(0, Math.Min(summary.Length, 63));
        menu.Items.Add(summary).Enabled = false;
        foreach (var state in states) {
            var item = new ToolStripMenuItem(state.workspace.Replace("&", "&&") + "  (PID " + state.pid + ")");
            menu.Items.Add(item);
            AddWorkspace(item.DropDownItems, state);
        }
        var pairingCode = ReadPairingCode();
        if (!string.IsNullOrEmpty(pairingCode)) {
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add("Copy Pairing Code (" + pairingCode + ")", null, (sender, args) => {
                try { Clipboard.SetText(pairingCode); } catch { }
            });
        }
    }

    static string ReadPairingCode() {
        try {
            var storageDir = Environment.GetEnvironmentVariable("VEXIL_STORAGE_DIR");
            if (string.IsNullOrEmpty(storageDir)) return null;
            var cfgPath = Path.Combine(storageDir, "network", "config.json");
            if (!File.Exists(cfgPath)) return null;
            var obj = Json.DeserializeObject(File.ReadAllText(cfgPath, Encoding.UTF8)) as System.Collections.Generic.Dictionary<string, object>;
            object codeObj;
            if (obj != null && obj.TryGetValue("pairingCode", out codeObj)) {
                return codeObj as string;
            }
        } catch { }
        return null;
    }

    static void AddWorkspace(ToolStripItemCollection items, Health state) {
        foreach (var agent in state.agents) {
            var label = agent.role.Replace("&", "&&") + " (" + agent.status + ")";
            items.Add("Cancel " + label, null, (sender, args) => {
                if (Confirm("Cancel " + label + "?"))
                    Send(state.workspace, new { type = "cancel_subagent", runId = agent.id });
            });
        }
        if (state.queued > 0) {
            items.Add("Clear queue", null, (sender, args) => {
                if (Confirm("Discard queued messages?")) Send(state.workspace, new { type = "clear_queued_messages" });
            });
        }
        items.Add("Stop workspace", null, (sender, args) => {
            if (Confirm("Stop the helper for " + state.workspace + "?")) Send(state.workspace, new { type = "shutdown" });
        }).Enabled = !state.busy;
    }

    static bool Confirm(string message) {
        return MessageBox.Show(message, "Vexil", MessageBoxButtons.YesNo,
            MessageBoxIcon.Question, MessageBoxDefaultButton.Button2) == DialogResult.Yes;
    }

    static void Send(string workspace, object command) {
        Commands.WriteLine(Json.Serialize(new { workspace, command }));
    }
}
