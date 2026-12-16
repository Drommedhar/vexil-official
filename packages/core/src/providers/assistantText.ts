import type { StartRunOptions } from './base.js';

export class AssistantText {
  private blockId: unknown;
  private pendingBreak = false;
  text = '';

  constructor(private readonly emit: StartRunOptions['onEvent']) {}

  startBlock(): void {
    this.pendingBreak = true;
    this.blockId = undefined;
  }

  append(chunk: string, id?: unknown): void {
    if (!chunk) return;
    if (id != null && this.blockId != null && id !== this.blockId) this.startBlock();
    if (id != null) this.blockId = id;

    let delta = chunk;
    if (this.pendingBreak && this.text) {
      const trailing = this.text.endsWith('\n\n') ? 2 : Number(this.text.endsWith('\n'));
      const leading = chunk.startsWith('\n\n') ? 2 : Number(chunk.startsWith('\n'));
      delta = '\n'.repeat(Math.max(0, 2 - trailing - leading)) + chunk;
    }
    this.pendingBreak = false;
    this.text += delta;
    this.emit({ type: 'text_delta', text: delta });
  }
}
