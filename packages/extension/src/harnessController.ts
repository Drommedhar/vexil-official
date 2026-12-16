import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import * as vscode from 'vscode';
import type { AttachmentRef, HostToWebviewMessage, ProviderId, WebviewToHostMessage } from '@drommedhar/shared';
import { HelperClient } from './helperClient.js';
import { HarnessStatusBar } from './statusBar.js';
import {
  collectWorkspaceFiles,
  filterAndRankWorkspaceFiles,
  resolveWorkspaceAttachment,
  type WorkspaceFileItem,
  type WorkspaceFolderDescriptor,
} from './workspaceFileSearch.js';

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);
const REMOTE_EXCLUDE_GLOB =
  '**/{node_modules,.git,.hg,.svn,.pnpm-store,.venv,__pycache__,.next,.nuxt,.turbo,.cache,.vexil/worktrees,.drommedhar/worktrees}/**';

export class HarnessController {
  private readonly client: HelperClient;
  private readonly attachmentsDir: string;
  private readonly statusBar = new HarnessStatusBar();
  private readonly disposables: vscode.Disposable[] = [];
  private webviewPoster: ((msg: HostToWebviewMessage) => void) | undefined;
  private readonly workspaceRoot: string;
  private cachedWorkspaceFiles:
    | { fetchedAt: number; files: WorkspaceFileItem[] }
    | undefined;
  private workspaceFilesPromise: Promise<WorkspaceFileItem[]> | undefined;

  constructor(context: vscode.ExtensionContext) {
    this.workspaceRoot =
      vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();

    const cfg = vscode.workspace.getConfiguration('vexil');
    this.attachmentsDir = path.join(context.globalStorageUri.fsPath, 'attachments');
    this.client = new HelperClient(context, this.workspaceRoot, cfg, (event) => {
      if (event.type === 'preference') {
        void context.globalState.update(event.key, event.value);
      } else if (event.type === 'diff') {
        void vscode.workspace.openTextDocument({ language: 'diff', content: event.content })
          .then(doc => vscode.window.showTextDocument(doc, { preview: true }));
      } else if (event.type === 'status') {
        this.statusBar.update(event.quotas, event.mode, event.running);
      } else {
        this.webviewPoster?.(event);
      }
    }, stopped => this.statusBar.disconnected(stopped));

    const invalidateFiles = () => {
      this.cachedWorkspaceFiles = undefined;
    };
    this.disposables.push(
      vscode.workspace.onDidChangeWorkspaceFolders(invalidateFiles),
      vscode.workspace.onDidCreateFiles(invalidateFiles),
      vscode.workspace.onDidDeleteFiles(invalidateFiles),
      vscode.workspace.onDidRenameFiles(invalidateFiles),
    );
  }

  initialize(): Promise<void> {
    return this.client.initialize();
  }

  startHelper(): void {
    this.client.start();
  }

  setWebviewPoster(poster: ((msg: HostToWebviewMessage) => void) | undefined): void {
    this.webviewPoster = poster;
    this.client.subscribe(Boolean(poster));
  }

  setChatVisible(visible: boolean): void {
    this.client.subscribe(visible);
  }

  async refreshAllUsage(allowProbe = false): Promise<void> {
    this.client.send({ type: 'refresh_usage', allowProbe });
  }

  async openMemoryFolder(): Promise<void> {
    const dir = vscode.workspace.getConfiguration('vexil').get('memoryDir', '.vexil/memory');
    await vscode.window.showTextDocument(vscode.Uri.file(path.resolve(this.workspaceRoot, dir, 'INDEX.md')));
  }

  async handleWebviewMessage(msg: WebviewToHostMessage): Promise<void> {
    try {
      switch (msg.type) {
        case 'set_usage_display_mode':
          await vscode.workspace
            .getConfiguration('vexil')
            .update('usageDisplayMode', msg.mode, vscode.ConfigurationTarget.Global);
          this.client.send(msg);
          return;
        case 'memory_open_file': {
          const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(msg.absolutePath));
          await vscode.window.showTextDocument(doc);
          return;
        }

        case 'run_login_in_terminal': {
          const cmdMap: Record<ProviderId, string> = {
            codex: 'codex login',
            claude: 'claude auth login',
            antigravity: 'agy login',
            lmstudio: 'lms server start',
          };
          const term = vscode.window.createTerminal({ name: `Vexil Login (${msg.provider})` });
          term.show();
          term.sendText(cmdMap[msg.provider]);
          return;
        }

        case 'pick_attachments':
          await this.handlePickAttachments(msg.source, msg.target);
          return;

        case 'save_pasted_image':
          await this.handleSavePastedImage(msg);
          return;

        case 'open_attachment':
          await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(msg.path));
          return;

        case 'reveal_in_explorer':
          await this.handleRevealInExplorer(msg.path);
          return;

        case 'search_workspace_files':
          await this.handleSearchWorkspaceFiles(msg.query, msg.requestId);
          return;

        case 'attach_by_path': {
          const att = await this.buildAttachmentFromPath(msg.path);
          this.webviewPoster?.({
            type: 'attachments_added',
            target: msg.target,
            attachments: [att],
          });
          return;
        }
        default:
          this.client.send(msg);
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      this.toast('error', message);
    }
  }

  private getWorkspaceFolderDescriptors(): WorkspaceFolderDescriptor[] {
    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length > 0) {
      return folders.map((f) => ({ name: f.name, fsPath: f.uri.fsPath }));
    }
    return [{ name: path.basename(this.workspaceRoot), fsPath: this.workspaceRoot }];
  }

  private async getWorkspaceFiles(): Promise<WorkspaceFileItem[]> {
    const now = Date.now();
    if (this.cachedWorkspaceFiles && now - this.cachedWorkspaceFiles.fetchedAt <= 20_000) {
      return this.cachedWorkspaceFiles.files;
    }

    if (!this.workspaceFilesPromise) {
      this.workspaceFilesPromise = this.scanAllWorkspaceFiles().finally(() => {
        this.workspaceFilesPromise = undefined;
      });
    }

    const files = await this.workspaceFilesPromise;
    this.cachedWorkspaceFiles = { fetchedAt: Date.now(), files };
    return files;
  }

  private async scanAllWorkspaceFiles(): Promise<WorkspaceFileItem[]> {
    const wsFolders = vscode.workspace.workspaceFolders ?? [];
    if (wsFolders.length === 0) {
      return collectWorkspaceFiles([
        { name: path.basename(this.workspaceRoot), fsPath: this.workspaceRoot },
      ]);
    }

    const includeFolderPrefix = wsFolders.length > 1;
    const localFolders: WorkspaceFolderDescriptor[] = [];
    const remoteFolders: vscode.WorkspaceFolder[] = [];

    for (const folder of wsFolders) {
      if (folder.uri.scheme === 'file') {
        localFolders.push({ name: folder.name, fsPath: folder.uri.fsPath });
      } else {
        remoteFolders.push(folder);
      }
    }

    const [localFiles, remoteLists] = await Promise.all([
      collectWorkspaceFiles(localFolders, { includeFolderPrefix }),
      Promise.all(
        remoteFolders.map(async (folder) => {
          const uris = await vscode.workspace.findFiles(
            new vscode.RelativePattern(folder, '**/*'),
            REMOTE_EXCLUDE_GLOB,
          );
          return uris.map((uri): WorkspaceFileItem => {
            const rel = vscode.workspace
              .asRelativePath(uri, includeFolderPrefix)
              .replace(/\\/g, '/');
            const base = path.basename(uri.fsPath);
            return {
              relativePath: rel,
              absolutePath: uri.fsPath,
              basename: base,
              isImage: IMAGE_EXTS.has(path.extname(base).toLowerCase()),
            };
          });
        }),
      ),
    ]);

    const seen = new Set<string>();
    const merged: WorkspaceFileItem[] = [];
    for (const item of [...localFiles, ...remoteLists.flat()]) {
      const key =
        process.platform === 'win32'
          ? path.resolve(item.absolutePath).toLowerCase()
          : path.resolve(item.absolutePath);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(item);
    }
    merged.sort((a, b) => a.relativePath.localeCompare(b.relativePath));
    return merged;
  }

  private async handleRevealInExplorer(rawPath: string): Promise<void> {
    const cleaned = rawPath
      .trim()
      .replace(/^file:\/\/\/?/i, '')
      .replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i, '');
    if (!cleaned) return;

    const candidates: string[] = [];
    if (path.isAbsolute(cleaned) || /^[A-Za-z]:[\\/]/.test(cleaned) || cleaned.startsWith('\\\\')) {
      candidates.push(path.resolve(cleaned));
    } else {
      for (const folder of this.getWorkspaceFolderDescriptors()) {
        candidates.push(path.resolve(folder.fsPath, cleaned));
      }
      const primary = path.resolve(this.workspaceRoot, cleaned);
      if (!candidates.includes(primary)) candidates.push(primary);
      // Also check `.vexil/memory` and `.vexil/memory/handoffs` for bare memory filenames (e.g. rules.md, slot.txt)
      const configuredMemoryDir = vscode.workspace
        .getConfiguration('vexil')
        .get<string>('memoryDir', '.vexil/memory');
      const memDir = path.resolve(this.workspaceRoot, configuredMemoryDir);
      candidates.push(path.join(memDir, cleaned));
      candidates.push(path.join(memDir, 'handoffs', cleaned));
    }

    let resolved: string | undefined;
    for (const cand of candidates) {
      try {
        await fs.stat(cand);
        resolved = cand;
        break;
      } catch {
        // Try next candidate
      }
    }

    // If the exact file wasn't found, fall back to its existing parent folder if absolute or in workspace.
    if (!resolved) {
      for (const cand of candidates) {
        const parent = path.dirname(cand);
        if (parent === cand) continue;
        try {
          const stat = await fs.stat(parent);
          if (stat.isDirectory()) {
            resolved = parent;
            break;
          }
        } catch {
          // keep searching
        }
      }
    }

    if (!resolved) {
      this.toast('warning', `Path not found on disk: ${cleaned}`);
      return;
    }

    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(resolved));
  }

  private async handleSearchWorkspaceFiles(query: string, requestId: string): Promise<void> {
    const allFiles = await this.getWorkspaceFiles();
    const scored = filterAndRankWorkspaceFiles(allFiles, query, 20);

    this.webviewPoster?.({
      type: 'workspace_file_suggestions',
      requestId,
      items: scored,
    });
  }

  private async handlePickAttachments(
    source: 'workspace' | 'external' | 'active_editor',
    target: 'composer' | 'dispatch',
  ): Promise<void> {
    const attachments: AttachmentRef[] = [];

    if (source === 'active_editor') {
      const editor = vscode.window.activeTextEditor;
      if (!editor || editor.document.uri.scheme !== 'file') {
        this.toast('warning', 'No active file editor to attach.');
        return;
      }
      const fsPath = editor.document.uri.fsPath;
      const sel = editor.selection;
      const lineRange = !sel.isEmpty
        ? `L${sel.start.line + 1}-L${sel.end.line + 1}`
        : undefined;
      attachments.push(await this.buildAttachmentFromPath(fsPath, lineRange));
    } else if (source === 'workspace') {
      const files = await this.getWorkspaceFiles();
      if (files.length === 0) {
        this.toast('warning', 'No workspace files found.');
        return;
      }
      const items = files.map((file) => ({
        label: file.relativePath,
        description: file.basename,
        fsPath: file.absolutePath,
      }));

      const picked = await vscode.window.showQuickPick(items, {
        canPickMany: true,
        placeHolder: 'Select workspace file(s) to reference',
      });
      if (!picked || picked.length === 0) return;

      for (const item of picked) {
        attachments.push(await this.buildAttachmentFromPath(item.fsPath));
      }
    } else {
      const picked = await vscode.window.showOpenDialog({
        canSelectMany: true,
        canSelectFiles: true,
        canSelectFolders: false,
        openLabel: 'Attach File(s)',
      });
      if (!picked || picked.length === 0) return;

      for (const uri of picked) {
        attachments.push(await this.buildAttachmentFromPath(uri.fsPath));
      }
    }

    if (attachments.length > 0) {
      this.webviewPoster?.({ type: 'attachments_added', target, attachments });
    }
  }

  private async handleSavePastedImage(
    msg: Extract<WebviewToHostMessage, { type: 'save_pasted_image' }>,
  ): Promise<void> {
    const match = /^data:([^;]+);base64,(.+)$/.exec(msg.dataUrl);
    if (!match || !match[2]) {
      this.toast('error', 'Invalid pasted image payload.');
      return;
    }

    const mimeType = msg.mimeType || match[1] || 'image/png';
    const ext = mimeType.includes('jpeg') || mimeType.includes('jpg')
      ? 'jpg'
      : mimeType.includes('webp')
        ? 'webp'
        : mimeType.includes('gif')
          ? 'gif'
          : 'png';

    await fs.mkdir(this.attachmentsDir, { recursive: true });
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-').slice(11, 19)}-${crypto.randomBytes(4).toString('hex')}`;
    const cleanedName = msg.filename?.replace(/[^a-zA-Z0-9._-]/g, '_').trim();
    const rawStem = cleanedName
      ? path.basename(cleanedName, path.extname(cleanedName)) || 'image'
      : 'screenshot';
    const isGenericClipboardName = /^(image|blob|paste|pasted|clipboard|screenshot)$/i.test(rawStem);
    const uniqueFileName = `${rawStem}-${stamp}.${ext}`;
    const label = cleanedName && !isGenericClipboardName ? cleanedName : uniqueFileName;
    const fullPath = path.join(this.attachmentsDir, uniqueFileName);
    const buffer = Buffer.from(match[2], 'base64');
    await fs.writeFile(fullPath, buffer);

    const attachment: AttachmentRef = {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: 'image',
      label,
      path: fullPath,
      mimeType,
      previewDataUrl: msg.dataUrl.length <= 350_000 ? msg.dataUrl : undefined,
      sizeBytes: buffer.length,
    };

    this.webviewPoster?.({
      type: 'attachments_added',
      target: msg.target,
      attachments: [attachment],
    });
  }

  private async buildAttachmentFromPath(
    fsPath: string,
    lineRange?: string,
  ): Promise<AttachmentRef> {
    const abs = path.resolve(fsPath);
    const ext = path.extname(abs).toLowerCase();
    const isImage = IMAGE_EXTS.has(ext);
    const { insideWorkspace, label } = resolveWorkspaceAttachment(
      abs,
      this.getWorkspaceFolderDescriptors(),
    );

    let sizeBytes: number | undefined;
    let previewDataUrl: string | undefined;
    const mimeType = isImage
      ? ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png'
      : undefined;

    try {
      const stat = await fs.stat(abs);
      sizeBytes = stat.size;
      if (isImage && stat.size <= 250_000) {
        const buf = await fs.readFile(abs);
        previewDataUrl = `data:${mimeType};base64,${buf.toString('base64')}`;
      }
    } catch {
      // Ignore stat errors.
    }

    return {
      id: `att-${crypto.randomBytes(4).toString('hex')}`,
      kind: isImage ? 'image' : insideWorkspace ? 'workspace_file' : 'external_file',
      label: lineRange ? `${label} (${lineRange})` : label,
      path: abs,
      mimeType,
      lineRange,
      previewDataUrl,
      sizeBytes,
    };
  }

  private toast(level: 'info' | 'warning' | 'error', message: string): void {
    this.webviewPoster?.({ type: 'toast', level, message });
  }

  dispose(): void {
    for (const d of this.disposables.splice(0)) {
      d.dispose();
    }
    this.client.dispose();
    this.statusBar.dispose();
  }
}



