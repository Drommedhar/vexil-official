import * as vscode from 'vscode';
import type { ChatPanelManager } from './chatPanelManager.js';

/**
 * Lightweight Activity Bar launcher view that opens the full middle-window
 * Vexil editor panel automatically whenever clicked or focused.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'vexil.chatView';

  constructor(private readonly panelManager: ChatPanelManager) {}

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    webviewView.webview.options = { enableScripts: true };
    webviewView.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <style>
    body {
      font-family: var(--vscode-font-family, system-ui);
      color: var(--vscode-foreground);
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      font-size: 13px;
    }
    button {
      background: var(--vscode-button-background);
      color: var(--vscode-button-foreground);
      border: none;
      border-radius: 4px;
      padding: 8px 12px;
      cursor: pointer;
      font-size: 13px;
    }
    button:hover { background: var(--vscode-button-hoverBackground); }
    p { margin: 0; color: var(--vscode-descriptionForeground); line-height: 1.45; }
  </style>
</head>
<body>
  <strong>Vexil</strong>
  <p>Vexil opens in the main editor area so Chat and Subagent Tasks sit comfortably side-by-side.</p>
  <button id="openBtn" type="button">Open Vexil Editor Tab</button>
  <script>
    const vscode = acquireVsCodeApi();
    document.getElementById('openBtn').addEventListener('click', () => {
      vscode.postMessage({ type: 'open' });
    });
  </script>
</body>
</html>`;

    webviewView.webview.onDidReceiveMessage((msg: { type?: string }) => {
      if (msg?.type === 'open') {
        this.panelManager.openOrReveal();
      }
    });

    webviewView.onDidChangeVisibility(() => {
      if (webviewView.visible) {
        this.panelManager.openOrReveal();
      }
    });

    // Auto-open the middle editor window immediately when the Activity Bar view resolves.
    this.panelManager.openOrReveal();
  }
}
