using System;
using System.Collections.Generic;
using System.Drawing;
using System.Windows.Forms;

namespace Vexil.Installer
{
    internal sealed class BusySessionsDialog : Form
    {
        public BusyResolutionStrategy SelectedStrategy { get; private set; } = BusyResolutionStrategy.Abort;

        public BusySessionsDialog(IReadOnlyList<WorkspaceSessionInfo> busySessions)
        {
            Text = "Vexil is Currently Running Work";
            StartPosition = FormStartPosition.CenterParent;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = false;
            ClientSize = new Size(640, 340);
            Font = new Font("Segoe UI", 9.5f);
            BackColor = Color.FromArgb(30, 30, 30);
            ForeColor = Color.FromArgb(235, 235, 235);

            var title = new Label
            {
                Text = "Active Vexil runs were detected",
                Font = new Font("Segoe UI", 12f, FontStyle.Bold),
                ForeColor = Color.FromArgb(245, 200, 90),
                AutoSize = true,
                Location = new Point(18, 16),
            };

            var desc = new Label
            {
                Text = "Hot Update checkpoints all active agents, worktrees, and queues, updates Vexil, and seamlessly hands every session back over on the new version:",
                Location = new Point(18, 46),
                Size = new Size(604, 42),
                ForeColor = Color.FromArgb(205, 205, 205),
            };

            var listBox = new TextBox
            {
                Multiline = true,
                ReadOnly = true,
                ScrollBars = ScrollBars.Vertical,
                Location = new Point(18, 96),
                Size = new Size(604, 168),
                BackColor = Color.FromArgb(22, 22, 22),
                ForeColor = Color.FromArgb(225, 225, 225),
                BorderStyle = BorderStyle.FixedSingle,
                Font = new Font("Consolas", 9f),
            };

            var lines = new List<string>();
            foreach (var s in busySessions)
            {
                lines.Add($"• {s.Workspace}");
                lines.Add($"  PID {s.Pid} — {s.FormatSummary()}");
            }
            listBox.Text = string.Join(Environment.NewLine, lines);

            var btnHandoff = new Button
            {
                Text = "Hot Update & Resume (Recommended)",
                Size = new Size(240, 34),
                Location = new Point(18, 282),
                BackColor = Color.FromArgb(14, 99, 156),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
            };
            btnHandoff.FlatAppearance.BorderSize = 0;
            btnHandoff.Click += (s, e) =>
            {
                SelectedStrategy = BusyResolutionStrategy.HotHandoff;
                DialogResult = DialogResult.OK;
                Close();
            };

            var btnWait = new Button
            {
                Text = "Wait Until Idle",
                Size = new Size(125, 34),
                Location = new Point(268, 282),
                BackColor = Color.FromArgb(52, 56, 66),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
            };
            btnWait.FlatAppearance.BorderSize = 0;
            btnWait.Click += (s, e) =>
            {
                SelectedStrategy = BusyResolutionStrategy.WaitUntilIdle;
                DialogResult = DialogResult.OK;
                Close();
            };

            var btnForce = new Button
            {
                Text = "Force Stop",
                Size = new Size(110, 34),
                Location = new Point(403, 282),
                BackColor = Color.FromArgb(170, 52, 48),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
            };
            btnForce.FlatAppearance.BorderSize = 0;
            btnForce.Click += (s, e) =>
            {
                SelectedStrategy = BusyResolutionStrategy.Force;
                DialogResult = DialogResult.OK;
                Close();
            };

            var btnCancel = new Button
            {
                Text = "Cancel",
                Size = new Size(98, 34),
                Location = new Point(524, 282),
                BackColor = Color.FromArgb(58, 58, 62),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat,
            };
            btnCancel.FlatAppearance.BorderSize = 0;
            btnCancel.Click += (s, e) =>
            {
                SelectedStrategy = BusyResolutionStrategy.Abort;
                DialogResult = DialogResult.Cancel;
                Close();
            };

            Controls.AddRange(new Control[] { title, desc, listBox, btnHandoff, btnWait, btnForce, btnCancel });
            AcceptButton = btnHandoff;
            CancelButton = btnCancel;
        }
    }
}
