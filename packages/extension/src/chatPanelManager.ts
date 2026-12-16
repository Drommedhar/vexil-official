import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as vscode from 'vscode';
import { WebviewToHostMessageSchema } from '@drommedhar/shared';
import type { HarnessController } from './harnessController.js';

export class ChatPanelManager implements vscode.Disposable {
  public static readonly viewType = 'vexil.chatPanel';
  private panel: vscode.WebviewPanel | undefined;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly controller: HarnessController,
  ) {}

  openOrReveal(): void {
    if (this.panel) {
      if (this.panel.visible) this.controller.setChatVisible(true);
      this.panel.reveal(vscode.ViewColumn.Active);
      return;
    }

    const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
    const workspace = workspaceFolders[0]?.uri;
    const panel = vscode.window.createWebviewPanel(
      ChatPanelManager.viewType,
      'Vexil',
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [
          vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
          ...workspaceFolders.map((f) => f.uri),
        ],
      },
    );

    panel.iconPath = vscode.Uri.joinPath(this.extensionUri, 'media', 'vexil.svg');
    panel.webview.html = this.getHtmlForWebview(panel.webview, workspace);

    this.panel = panel;

    panel.webview.onDidReceiveMessage((raw: unknown) => {
      const parsed = WebviewToHostMessageSchema.safeParse(raw);
      if (!parsed.success) return;
      void this.controller.handleWebviewMessage(parsed.data);
    });

    this.controller.setWebviewPoster((msg) => {
      void panel.webview.postMessage(msg);
    });

    let visible = panel.visible;
    panel.onDidChangeViewState(() => {
      if (panel.visible === visible) return;
      visible = panel.visible;
      this.controller.setChatVisible(visible);
    });

    panel.onDidDispose(() => {
      this.controller.setWebviewPoster(undefined);
      this.panel = undefined;
    });
  }

  private getHtmlForWebview(webview: vscode.Webview, workspace?: vscode.Uri): string {
    const webviewDist = path.join(this.extensionUri.fsPath, 'dist', 'webview');
    const manifestHtmlPath = path.join(webviewDist, 'index.html');
    const nonce = crypto.randomBytes(16).toString('hex');

    if (fs.existsSync(manifestHtmlPath)) {
      let html = fs.readFileSync(manifestHtmlPath, 'utf8');
      const baseUri = webview.asWebviewUri(
        vscode.Uri.joinPath(this.extensionUri, 'dist', 'webview'),
      );

      html = html.replace(
        /(src|href)="\.?\/?([^"]+)"/g,
        (_match, attr: string, assetPath: string) => {
          if (/^https?:|^data:/.test(assetPath)) return `${attr}="${assetPath}"`;
          const clean = assetPath.replace(/^\/+/, '');
          return `${attr}="${baseUri.toString()}/${clean}"`;
        },
      );

      if (workspace) {
        const imageRoot = encodeURIComponent(JSON.stringify({
          path: workspace.fsPath,
          uri: webview.asWebviewUri(workspace).toString(),
        }));
        html = html.replace('<head>', `<head><meta name="vexil-workspace" content="${imageRoot}">`);
      }
      const csp = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; img-src ${webview.cspSource} data:;">`;
      html = html.replace('<head>', `<head>\n    ${csp}`);
      html = html.replace(/<script\b/g, `<script nonce="${nonce}"`);
      return html;
    }

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';" />
  <title>Vexil</title>
</head>
<body style="font-family: var(--vscode-font-family); color: var(--vscode-foreground); padding: 24px;">
  <h3>Vexil Webview bundle not built</h3>
  <p>Run <code>pnpm build</code> in the repository root to compile the webview bundle.</p>
</body>
</html>`;
  }

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }
}
