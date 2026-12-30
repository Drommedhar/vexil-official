import fs from 'node:fs/promises';
import path from 'node:path';
import type { SubagentRun } from '@drommedhar/shared';
import { atomicWriteFile } from '../process/atomicFile.js';

/** One subagent run on disk, so it survives an update, a crash or a killed helper. */
export interface StoredRun {
  run: SubagentRun;
  /** The orchestrator has seen how this run ended. */
  reported: boolean;
  /** Started by another PC, which decides whether it goes on. */
  hosted: boolean;
  savedAt: string;
}

const SAVE_DELAY_MS = 3000;
const MAX_FINISHED_RUNS = 40;
const MAX_AGE_MS = 7 * 24 * 60 * 60_000;
const MAX_TOOL_CALLS = 50;
const MAX_ARGS_CHARS = 300;
const MAX_OUTPUT_CHARS = 50_000;
const MAX_THOUGHTS_CHARS = 2000;

/** Keeps the runs of one workspace as one small file each, written only when a run changed. */
export class RunStore {
  private readonly written = new Map<string, string>();
  private timer?: NodeJS.Timeout;
  private saving: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    private readonly dir: string,
    private readonly getRuns: () => Array<Omit<StoredRun, 'savedAt'>>,
  ) {}

  async load(): Promise<StoredRun[]> {
    const names = await fs.readdir(this.dir).catch(() => [] as string[]);
    const loaded = await Promise.all(names.filter((name) => name.endsWith('.json')).map(async (name) => {
      try {
        const stored = JSON.parse(await fs.readFile(path.join(this.dir, name), 'utf8')) as StoredRun;
        if (`${stored.run.id}.json` !== name) return undefined;
        this.written.set(stored.run.id, '');
        return stored;
      } catch {
        return undefined;
      }
    }));
    return loaded.filter((stored): stored is StoredRun => stored !== undefined);
  }

  schedule(): void {
    if (this.closed || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.save();
    }, SAVE_DELAY_MS);
    this.timer.unref();
  }

  /** Saves the runs as they are now and ignores what happens to them while the helper stops. */
  close(): Promise<void> {
    if (!this.closed) {
      clearTimeout(this.timer);
      this.save();
      this.closed = true;
    }
    return this.saving;
  }

  private save(): void {
    const kept = selectRuns(this.getRuns());
    const changed: Array<[string, string]> = [];
    for (const entry of kept) {
      const content = JSON.stringify({ ...entry, run: trimRun(entry.run) });
      if (this.written.get(entry.run.id) === content) continue;
      this.written.set(entry.run.id, content);
      changed.push([entry.run.id, `${content.slice(0, -1)},"savedAt":${JSON.stringify(new Date().toISOString())}}`]);
    }
    const keptIds = new Set(kept.map(({ run }) => run.id));
    const removed = [...this.written.keys()].filter((id) => !keptIds.has(id));
    for (const id of removed) this.written.delete(id);
    if (!changed.length && !removed.length) return;

    this.saving = this.saving.then(async () => {
      try {
        await Promise.all([
          ...changed.map(([id, content]) => atomicWriteFile(path.join(this.dir, `${id}.json`), content, { mode: 0o600 })),
          ...removed.map((id) => fs.rm(path.join(this.dir, `${id}.json`), { force: true })),
        ]);
      } catch (err) {
        for (const [id] of changed) this.written.set(id, '');
        console.warn('[vexil-runs] Could not save subagent runs:', err);
      }
    });
  }
}

function selectRuns(all: Array<Omit<StoredRun, 'savedAt'>>): Array<Omit<StoredRun, 'savedAt'>> {
  const live = all.filter(({ run }) => !run.finishedAt);
  const finished = all
    .filter(({ run }) => run.finishedAt && Date.now() - Date.parse(run.finishedAt) < MAX_AGE_MS)
    .sort((a, b) => b.run.finishedAt!.localeCompare(a.run.finishedAt!))
    .slice(0, MAX_FINISHED_RUNS);
  return [...live, ...finished];
}

function trimRun(run: SubagentRun): SubagentRun {
  return {
    ...run,
    outputText: run.outputText.slice(-MAX_OUTPUT_CHARS),
    thoughtsText: run.thoughtsText.slice(-MAX_THOUGHTS_CHARS),
    toolCalls: run.toolCalls.slice(-MAX_TOOL_CALLS).map(({ resultPreview: _, ...call }) => ({
      ...call,
      argsPreview: call.argsPreview.slice(0, MAX_ARGS_CHARS),
    })),
  };
}
