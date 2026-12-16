import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { ClaudeAdapter, CodexAdapter, AntigravityAdapter } from '@drommedhar/core';

for (const adapter of [ClaudeAdapter, CodexAdapter, AntigravityAdapter]) {
  adapter.prototype.discover = async function () {
    return {
      snapshot: {
        provider: this.provider, availability: 'available', buckets: [],
        fetchedAt: new Date().toISOString(), source: 'live', isStale: false,
      },
      models: [],
    };
  };
}

ClaudeAdapter.prototype.startRun = async options => ({
  provider: 'claude',
  runId: options.runId,
  isTurnActive: () => true,
  getSessionId: () => 'fixture',
  sendLiveUpdate: async () => 'delivered_next_turn',
  cancel: async () => {},
  async waitForCompletion() {
    await delay(50);
    options.onEvent({ type: 'text_delta', text: 'first' });
    while (!existsSync('continue')) await delay(20);
    options.onEvent({ type: 'text_delta', text: ' second' });
    return { outputText: 'first second' };
  },
});

void import('../src/helper.js');
