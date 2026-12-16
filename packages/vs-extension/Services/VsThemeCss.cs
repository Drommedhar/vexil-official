using System;
using System.Drawing;
using System.Text;
using Microsoft.VisualStudio.PlatformUI;
using Microsoft.VisualStudio.Shell;

namespace Vexil.VisualStudio.Services
{
    public static class VsThemeCss
    {
        public static string BuildCssVariablesScript()
        {
            var editorBg = Hex(EnvironmentColors.ToolWindowBackgroundColorKey, "#1e1e1e");
            var sideBarBg = Hex(EnvironmentColors.CommandBarGradientBeginColorKey, "#252526");
            var fg = Hex(EnvironmentColors.ToolWindowTextColorKey, "#cccccc");
            var muted = Hex(EnvironmentColors.PanelTextColorKey, "#9d9d9d");
            var border = Hex(EnvironmentColors.ToolWindowBorderColorKey, "#3c3c3c");
            var inputBg = Hex(EnvironmentColors.ComboBoxBackgroundColorKey, "#2d2d30");
            var btnBg = Hex(EnvironmentColors.StartPageButtonPinHoverColorKey, "#0e639c");
            var btnHover = Hex(EnvironmentColors.AccentMediumColorKey, "#1177bb");
            var focus = Hex(EnvironmentColors.AccentDarkColorKey, "#007fd4");
            var link = Hex(EnvironmentColors.ControlLinkTextColorKey, "#3794ff");
            var codeBg = Hex(EnvironmentColors.ToolWindowTabGradientBeginColorKey, "#181818");

            var sb = new StringBuilder();
            sb.Append("(function(){const r=document.documentElement.style;");
            AppendVar(sb, "--vscode-editor-background", editorBg);
            AppendVar(sb, "--vscode-sideBar-background", sideBarBg);
            AppendVar(sb, "--vscode-foreground", fg);
            AppendVar(sb, "--vscode-descriptionForeground", muted);
            AppendVar(sb, "--vscode-panel-border", border);
            AppendVar(sb, "--vscode-input-background", inputBg);
            AppendVar(sb, "--vscode-input-placeholderForeground", muted);
            AppendVar(sb, "--vscode-button-background", btnBg);
            AppendVar(sb, "--vscode-button-hoverBackground", btnHover);
            AppendVar(sb, "--vscode-button-foreground", "#ffffff");
            AppendVar(sb, "--vscode-focusBorder", focus);
            AppendVar(sb, "--vscode-textLink-foreground", link);
            AppendVar(sb, "--vscode-textCodeBlock-background", codeBg);
            AppendVar(sb, "--vscode-font-family", "'Segoe UI', system-ui, -apple-system, sans-serif");
            AppendVar(sb, "--vscode-editor-font-family", "Cascadia Code, Consolas, 'Courier New', monospace");
            AppendVar(sb, "--vscode-font-size", "13px");
            sb.Append("})();");
            return sb.ToString();
        }

        private static void AppendVar(StringBuilder sb, string name, string value)
        {
            var escaped = value.Replace("\\", "\\\\").Replace("'", "\\'");
            sb.Append("r.setProperty('").Append(name).Append("','").Append(escaped).Append("');");
        }

        private static string Hex(ThemeResourceKey key, string fallback)
        {
            try
            {
                Color c = VSColorTheme.GetThemedColor(key);
                if (c.A == 0) return fallback;
                return $"#{c.R:x2}{c.G:x2}{c.B:x2}";
            }
            catch
            {
                return fallback;
            }
        }
    }
}
