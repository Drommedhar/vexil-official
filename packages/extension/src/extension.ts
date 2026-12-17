import * as vscode from 'vscode';
import { ChatPanelManager } from './chatPanelManager.js';
import { ChatViewProvider } from './chatViewProvider.js';
import { HarnessController } from './harnessController.js';

let controller: HarnessController | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  controller = new HarnessController(context);
  const panelManager = new ChatPanelManager(context.extensionUri, controller);
  const launcherView = new ChatViewProvider(panelManager);

  context.subscriptions.push(
    controller,
    panelManager,
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, launcherView),
    vscode.commands.registerCommand('vexil.openChat', () => {
      controller?.startHelper();
      panelManager.openOrReveal();
    }),
    vscode.commands.registerCommand('vexil.startHelper', () => controller?.startHelper()),
    vscode.commands.registerCommand('vexil.refreshUsage', async () => {
      await controller?.refreshAllUsage(false);
    }),
    vscode.commands.registerCommand('vexil.openMemoryFolder', async () => {
      await controller?.openMemoryFolder();
    }),
    vscode.commands.registerCommand('vexil.switchHost', async () => {
      await controller?.pickAndSwitchHost();
    }),
    vscode.commands.registerCommand('vexil.showPairingCode', async () => {
      await controller?.showPairingCode();
    }),
  );

  void controller.initialize();
}

export function deactivate(): void {
  controller?.dispose();
  controller = undefined;
}
