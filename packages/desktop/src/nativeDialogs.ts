import { execFile, spawn } from 'node:child_process';
import path from 'node:path';
import type { ProviderId } from '@drommedhar/shared';

function runExecFile(
  command: string,
  args: string[],
  timeoutMs = 120_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(command, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
      const code = err && typeof (err as NodeJS.ErrnoException).code === 'number'
        ? Number((err as NodeJS.ErrnoException).code)
        : err
          ? 1
          : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

export async function pickFolderNativeDialog(initialDir?: string): Promise<string | undefined> {
  if (process.platform === 'win32') {
    const initEsc = (initialDir ?? '').replace(/'/g, "''");
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
      "$dlg.Description = 'Select Vexil Workspace Folder'",
      '$dlg.UseDescriptionForTitle = $true',
      '$dlg.ShowNewFolderButton = $true',
      initEsc ? `if (Test-Path -LiteralPath '${initEsc}') { $dlg.SelectedPath = '${initEsc}' }` : '',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { [Console]::Out.Write($dlg.SelectedPath) }',
    ]
      .filter(Boolean)
      .join('; ');
    const res = await runExecFile('powershell.exe', [
      '-NoProfile',
      '-STA',
      '-WindowStyle',
      'Hidden',
      '-Command',
      script,
    ]);
    const picked = res.stdout.trim();
    return picked.length > 0 ? picked : undefined;
  }

  if (process.platform === 'darwin') {
    const res = await runExecFile('osascript', [
      '-e',
      'POSIX path of (choose folder with prompt "Select Vexil Workspace Folder")',
    ]);
    const picked = res.stdout.trim().replace(/\/$/, '');
    return picked.length > 0 ? picked : undefined;
  }

  const zenity = await runExecFile('zenity', ['--file-selection', '--directory', '--title=Select Vexil Workspace Folder']);
  if (zenity.code === 0 && zenity.stdout.trim()) {
    return zenity.stdout.trim();
  }
  const kdialog = await runExecFile('kdialog', ['--getexistingdirectory', initialDir ?? process.cwd()]);
  return kdialog.code === 0 && kdialog.stdout.trim() ? kdialog.stdout.trim() : undefined;
}

export async function pickFilesNativeDialog(opts: {
  initialDir?: string;
  imagesOnly?: boolean;
}): Promise<string[]> {
  if (process.platform === 'win32') {
    const initEsc = (opts.initialDir ?? '').replace(/'/g, "''");
    const filter = opts.imagesOnly
      ? 'Images (*.png;*.jpg;*.jpeg;*.webp;*.gif)|*.png;*.jpg;*.jpeg;*.webp;*.gif|All files (*.*)|*.*'
      : 'All files (*.*)|*.*|Images (*.png;*.jpg;*.jpeg;*.webp;*.gif)|*.png;*.jpg;*.jpeg;*.webp;*.gif';
    const title = opts.imagesOnly ? 'Attach Image(s)' : 'Attach File(s)';
    const script = [
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dlg = New-Object System.Windows.Forms.OpenFileDialog',
      `$dlg.Title = '${title}'`,
      `$dlg.Filter = '${filter}'`,
      '$dlg.Multiselect = $true',
      initEsc ? `if (Test-Path -LiteralPath '${initEsc}') { $dlg.InitialDirectory = '${initEsc}' }` : '',
      'if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { $dlg.FileNames | ForEach-Object { [Console]::Out.WriteLine($_) } }',
    ]
      .filter(Boolean)
      .join('; ');
    const res = await runExecFile('powershell.exe', [
      '-NoProfile',
      '-STA',
      '-WindowStyle',
      'Hidden',
      '-Command',
      script,
    ]);
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  if (process.platform === 'darwin') {
    const prompt = opts.imagesOnly ? 'Attach Image(s)' : 'Attach File(s)';
    const typeClause = opts.imagesOnly ? ' of type {"public.image"}' : '';
    const script = `set chosen to choose file with prompt "${prompt}"${typeClause} with multiple selections allowed
set out to ""
repeat with f in chosen
  set out to out & (POSIX path of f) & linefeed
end repeat
return out`;
    const res = await runExecFile('osascript', ['-e', script]);
    return res.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }

  const args = ['--file-selection', '--multiple', '--separator=\n'];
  if (opts.imagesOnly) {
    args.push('--file-filter=Images | *.png *.jpg *.jpeg *.webp *.gif');
  }
  const zenity = await runExecFile('zenity', args);
  if (zenity.code === 0) {
    return zenity.stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
  }
  return [];
}

export function openFileInOs(filePath: string): void {
  const resolved = path.resolve(filePath);
  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', '""', resolved], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', [resolved], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawn('xdg-open', [resolved], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

export function revealInOsExplorer(targetPath: string): void {
  const resolved = path.resolve(targetPath);
  if (process.platform === 'win32') {
    const child = spawn('explorer.exe', [`/select,${resolved}`], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    const child = spawn('open', ['-R', resolved], { detached: true, stdio: 'ignore' });
    child.unref();
  } else {
    const child = spawn('xdg-open', [path.dirname(resolved)], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}

export function launchLoginTerminal(provider: ProviderId): void {
  const cmd =
    provider === 'codex'
      ? 'codex login'
      : provider === 'claude'
        ? 'claude'
        : provider === 'antigravity'
          ? 'agy login'
          : 'lms status';

  if (process.platform === 'win32') {
    const child = spawn('cmd.exe', ['/c', 'start', 'Vexil Login', 'cmd.exe', '/k', cmd], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
  } else if (process.platform === 'darwin') {
    const escaped = cmd.replace(/"/g, '\\"');
    const child = spawn(
      'osascript',
      ['-e', `tell application "Terminal" to do script "${escaped}"`],
      { detached: true, stdio: 'ignore' },
    );
    child.unref();
  } else {
    const child = spawn('x-terminal-emulator', ['-e', cmd], { detached: true, stdio: 'ignore' });
    child.unref();
  }
}
