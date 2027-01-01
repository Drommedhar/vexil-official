import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntigravityAdapter, ClaudeAdapter, CodexAdapter, type StartRunOptions } from '@drommedhar/core';
import type { HarnessStateSnapshot } from '@drommedhar/shared';
import { HarnessSession } from '../src/harnessSession.js';
import type { HelperEvent } from '../src/transport.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function callMcpRpc(
  env: Record<string, string>,
  tool: string,
  args: Record<string, unknown>,
): Promise<{ ok: boolean; result?: unknown; error?: string }> {
  const res = await fetch(`${env.DROMMEDHAR_CONTROL_URL}/rpc`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.DROMMEDHAR_CONTROL_TOKEN}`,
    },
    body: JSON.stringify({
      tool,
      args,
      caller: {
        runId: env.DROMMEDHAR_RUN_ID,
        provider: env.DROMMEDHAR_PROVIDER,
        model: env.DROMMEDHAR_MODEL,
      },
    }),
  });
  return (await res.json()) as { ok: boolean; result?: unknown; error?: string };
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, {
      recursive: true, force: true, maxRetries: 5, retryDelay: 50,
    })),
  );
});

describe('HarnessSession subagent question routing through Orchestrator', () => {
  function setupAdapterMocks(
    onStartRun: (opts: StartRunOptions) => Promise<string>,
    onLiveUpdate?: (
      opts: StartRunOptions,
      update: { message: string; mode: string },
    ) => Promise<'injected_mid_turn' | 'interrupted_and_resumed' | 'delivered_next_turn'>,
  ) {
    for (const [Cls, provider] of [
      [CodexAdapter, 'codex'],
      [ClaudeAdapter, 'claude'],
      [AntigravityAdapter, 'antigravity'],
    ] as const) {
      vi.spyOn(Cls.prototype, 'discover').mockResolvedValue({
        snapshot: {
          provider,
          availability: 'available',
          buckets: [],
          fetchedAt: new Date().toISOString(),
          source: 'live',
          isStale: false,
        },
        models: [
          {
            provider,
            id: `${provider}-model`,
            displayName: `${provider} Model`,
            supportedEfforts: ['medium', 'high'],
            defaultEffort: 'high',
            isAvailable: true,
          },
        ],
      });

      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts) => {
        const done = onStartRun(opts).then((outputText) => ({
          outputText,
          sessionId: `sess-${opts.runId}`,
        }));
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async (update) =>
            onLiveUpdate ? onLiveUpdate(opts, update) : 'injected_mid_turn',
          cancel: async () => {},
          waitForCompletion: () => done,
        };
      });
    }
  }

  async function createSession(events: HelperEvent[]): Promise<HarnessSession> {
    const root = await makeTempDir('vexil-session-q-');
    const session = new HarnessSession(
      {
        workspaceRoot: root,
        storageDir: path.join(root, 'storage'),
        memoryDir: '.vexil/memory',
        enableGlobalMemory: false,
        usageDisplayMode: 'remaining',
        usagePollIntervalSeconds: 3600,
        cliPaths: {},
        preferences: {
          orchestratorConfig: {
            provider: 'antigravity',
            model: 'antigravity-model',
            effort: 'high',
            permissionMode: 'accept-edits',
          },
        },
      },
      (event) => events.push(event),
    );
    await session.initialize();
    return session;
  }

  function latestSnapshot(events: readonly HelperEvent[]): HarnessStateSnapshot | undefined {
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i];
      if (ev?.type === 'state_snapshot') return ev.state;
    }
    return undefined;
  }

  const prompt = {
    type: 'send_chat', text: 'Coordinate the work', provider: 'claude',
    model: 'claude-model', effort: 'high', permissionMode: 'read-only',
  } as const;

  it('saves a whole open card when switching to unattended, persists later cards and sends grouped replies', async () => {
    const events: HelperEvent[] = [];
    const prompts: string[] = [];
    const results: unknown[] = [];
    setupAdapterMocks(async opts => {
      prompts.push(opts.prompt);
      if (prompts.length === 1) {
        const questions = [{ question: 'Which OS?' }, { question: 'Which build?' }];
        const first = await callMcpRpc(opts.mcpServerEnv!, 'ask_user', { questions });
        results.push(first.result);
        const second = await callMcpRpc(opts.mcpServerEnv!, 'ask_user', {
          questions: [{ question: 'What version?' }],
        });
        results.push(second.result);
      }
      return 'Done.';
    });
    const session = await createSession(events);
    try {
      const turn = session.handleWebviewMessage(prompt);
      await waitFor(() => latestSnapshot(events)?.pendingQuestions.length === 1);
      const open = latestSnapshot(events)!.pendingQuestions[0]!;
      expect(open.questions).toHaveLength(2);
      await session.handleWebviewMessage({
        type: 'answer_user_question', questionId: open.id,
        answers: [{ itemId: 'q-1', selectedOptions: ['Windows'] }],
      });
      expect(latestSnapshot(events)!.pendingQuestions).toHaveLength(1);
      await session.handleWebviewMessage({ type: 'set_unattended', enabled: true });
      await turn;
      expect(results).toHaveLength(2);
      for (const result of results) expect(result).toMatchObject({ deferred: true, answers: [] });
      const conversationId = latestSnapshot(events)!.activeConversationId;
      await session.handleWebviewMessage({ type: 'new_conversation' });
      expect(latestSnapshot(events)!.unattended).toBeFalsy();
      await session.handleWebviewMessage({ type: 'select_conversation', conversationId });
      expect(latestSnapshot(events)!.savedQuestions).toHaveLength(2);
      expect(latestSnapshot(events)!.unattended).toBe(true);
      await session.handleWebviewMessage({ type: 'set_unattended', enabled: false });
      await session.handleWebviewMessage({
        type: 'answer_user_question', questionId: open.id,
        answers: [
          { itemId: 'q-1', selectedOptions: ['Windows'] },
          { itemId: 'q-2', selectedOptions: [], customAnswer: 'Debug' },
        ],
      });
      expect(prompts[1]).toContain('Windows');
      expect(prompts[1]).toContain('Debug');
      expect(prompts[1]).toContain('ask_user');
      expect(latestSnapshot(events)!.savedQuestions).toHaveLength(1);
    } finally {
      await session.dispose();
    }
  });

  it('makes a direct prose question answerable without starting a correction turn', async () => {
    const events: HelperEvent[] = [];
    const prompts: string[] = [];
    setupAdapterMocks(async opts => {
      prompts.push(opts.prompt);
      return prompts.length === 1 ? 'Tests passed. Which target should I use?\nShould I tag it?' : 'Done.';
    });
    const session = await createSession(events);
    try {
      await session.handleWebviewMessage(prompt);
      const card = latestSnapshot(events)!.pendingQuestions[0]!;
      expect(card.questions[0]?.question).toBe('Which target should I use?');
      expect(prompts).toHaveLength(1);
      await session.handleWebviewMessage({
        type: 'answer_user_question', questionId: card.id,
        answers: [
          { itemId: card.questions[0]!.id, selectedOptions: [], customAnswer: 'Staging' },
          { itemId: card.questions[1]!.id, selectedOptions: [], customAnswer: 'Skip tags' },
        ],
      });
      expect(prompts[1]).toContain('Staging');
      expect(prompts[1]).toContain('Skip tags');
      expect(latestSnapshot(events)!.pendingQuestions).toHaveLength(0);
    } finally {
      await session.dispose();
    }
  });

  it('routes a subagent question to an idle Orchestrator so it can answer directly without asking the user', async () => {
    const events: HelperEvent[] = [];
    let subagentAnswer: unknown;
    const orchestratorPrompts: string[] = [];
    let userQuestionObserved = false;

    setupAdapterMocks(async (opts) => {
      const env = opts.mcpServerEnv!;
      if (env.DROMMEDHAR_IS_ORCHESTRATOR === '1') {
        orchestratorPrompts.push(opts.prompt);
        const listed = await callMcpRpc(env, 'list_subagent_questions', {});
        const pending = (listed.result as { pendingSubagentQuestions: Array<{ id: string }> })
          .pendingSubagentQuestions;
        if (pending.length > 0) {
          await callMcpRpc(env, 'answer_subagent_question', {
            questionId: pending[0]!.id,
            answer: 'Use strict mode in tsconfig.',
          });
          return 'Answered subagent question directly.';
        }
        return 'Noted subagent stop.';
      }

      // Subagent calls ask_coordinator
      const rpc = await callMcpRpc(env, 'ask_coordinator', {
        question: 'Should I enable strict mode?',
        context: 'Editing tsconfig.json',
      });
      subagentAnswer = rpc.result;
      return 'Subagent finished with answer.';
    });

    const session = await createSession(events);
    try {
      await session.handleWebviewMessage({
        type: 'spawn_subagent',
        request: {
          role: 'Config Worker',
          provider: 'claude',
          model: 'claude-model',
          effort: 'high',
          prompt: 'Update tsconfig',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
      });

      await waitFor(() => subagentAnswer !== undefined);
      await waitFor(() => !latestSnapshot(events)?.isOrchestratorBusy);

      for (const ev of events) {
        if (ev.type === 'state_snapshot' && ev.state.pendingQuestions.length > 0) {
          userQuestionObserved = true;
        }
      }

      expect(userQuestionObserved).toBe(false);
      expect(
        orchestratorPrompts.some(
          (p) =>
            p.includes('[SUBAGENT QUESTION ROUTED TO ORCHESTRATOR]') &&
            p.includes('Should I enable strict mode?'),
        ),
      ).toBe(true);
      expect(subagentAnswer).toEqual({
        answeredBy: 'coordinator',
        answer: 'Use strict mode in tsconfig.',
      });
    } finally {
      await session.dispose();
    }
  });

  it('allows the Orchestrator to forward a routed subagent question to the user and relay the answer back', async () => {
    const events: HelperEvent[] = [];
    let subagentAnswer: unknown;

    setupAdapterMocks(async (opts) => {
      const env = opts.mcpServerEnv!;
      if (env.DROMMEDHAR_IS_ORCHESTRATOR === '1') {
        const listed = await callMcpRpc(env, 'list_subagent_questions', {});
        const pending = (listed.result as { pendingSubagentQuestions: Array<{ id: string }> })
          .pendingSubagentQuestions;
        expect(pending).toHaveLength(1);

        const userResp = await callMcpRpc(env, 'ask_user', {
          title: 'Choose deployment target',
          relayToSubagentQuestionId: pending[0]!.id,
          questions: [
            {
              id: 'target',
              question: 'Deploy to staging or prod?',
              options: [{ label: 'Staging', recommended: true }, { label: 'Production' }],
            },
          ],
        });
        expect(userResp.ok).toBe(true);
        return 'Forwarded user decision to subagent.';
      }

      const rpc = await callMcpRpc(env, 'ask_coordinator', {
        question: 'Deploy to staging or prod?',
      });
      subagentAnswer = rpc.result;
      return 'Deployed as instructed.';
    });

    const session = await createSession(events);
    try {
      await session.handleWebviewMessage({
        type: 'spawn_subagent',
        request: {
          role: 'Deploy Worker',
          provider: 'codex',
          model: 'codex-model',
          effort: 'high',
          prompt: 'Prepare deployment',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
      });

      // Wait until the Orchestrator escalates the question to the user
      await waitFor(() => (latestSnapshot(events)?.pendingQuestions.length ?? 0) === 1);
      const userQuestion = latestSnapshot(events)!.pendingQuestions[0]!;
      expect(userQuestion.forwardedFromSubagent?.role).toBe('Deploy Worker');

      await session.handleWebviewMessage({
        type: 'answer_user_question',
        questionId: userQuestion.id,
        answers: [{ itemId: 'target', selectedOptions: ['Staging'] }],
      });

      await waitFor(() => subagentAnswer !== undefined);
      await waitFor(() => !latestSnapshot(events)?.isOrchestratorBusy);

      expect(subagentAnswer).toEqual({
        answeredBy: 'user',
        answer: 'Staging',
      });
    } finally {
      await session.dispose();
    }
  });

  it('releases a relayed worker in unattended mode without reporting a user decision', async () => {
    const events: HelperEvent[] = [];
    let response: unknown;
    setupAdapterMocks(async opts => {
      const env = opts.mcpServerEnv!;
      if (env.DROMMEDHAR_IS_ORCHESTRATOR !== '1') {
        response = (await callMcpRpc(env, 'ask_coordinator', { question: 'Deploy?' })).result;
        return 'Skipped deployment.';
      }
      const pending = latestSnapshot(events)?.pendingSubagentQuestions[0];
      if (pending) {
        await callMcpRpc(env, 'ask_user', {
          questions: [{ question: 'Deploy?' }],
          relayToSubagentQuestionId: pending.id,
        });
      }
      return 'Done.';
    });
    const session = await createSession(events);
    try {
      await session.handleWebviewMessage({ type: 'set_unattended', enabled: true });
      await session.handleWebviewMessage({
        type: 'spawn_subagent',
        request: {
          role: 'Worker', provider: 'codex', model: 'codex-model', effort: 'high',
          prompt: 'Check deployment', permissionMode: 'read-only', workspaceMode: 'shared',
        },
      });
      await waitFor(() => response !== undefined && !latestSnapshot(events)?.isOrchestratorBusy);
      expect(response).toMatchObject({
        answeredBy: 'coordinator', answer: expect.stringContaining('No user approval'),
      });
      expect(latestSnapshot(events)?.pendingQuestions).toHaveLength(0);
      expect(latestSnapshot(events)?.savedQuestions?.[0]?.forwardedFromSubagent?.role).toBe('Worker');
    } finally {
      await session.dispose();
    }
  });

  it('steers a busy Orchestrator live when a worker calls ask_coordinator mid-turn', async () => {
    const events: HelperEvent[] = [];
    const steeredMessages: string[] = [];
    let subagentAnswer: unknown;
    let releaseOrchestrator!: () => void;
    const orchGate = new Promise<void>((resolve) => {
      releaseOrchestrator = resolve;
    });
    let orchEnv: Record<string, string> | undefined;

    setupAdapterMocks(
      async (opts) => {
        const env = opts.mcpServerEnv ?? {};
        if (env.DROMMEDHAR_IS_ORCHESTRATOR === '1') {
          orchEnv = env;
          await orchGate;
          return 'Orchestrator finished after answering live steer.';
        }

        const rpc = await callMcpRpc(env, 'ask_coordinator', {
          question: 'Which port should the dev server bind to?',
        });
        subagentAnswer = rpc.result;
        return 'Started server on answered port.';
      },
      async (opts, update) => {
        if (opts.mcpServerEnv?.DROMMEDHAR_IS_ORCHESTRATOR === '1') {
          steeredMessages.push(update.message);
          // Simulate Orchestrator immediately handling the steered question mid-turn
          const listed = await callMcpRpc(orchEnv!, 'list_subagent_questions', {});
          const pending = (listed.result as { pendingSubagentQuestions: Array<{ id: string }> })
            .pendingSubagentQuestions;
          if (pending.length > 0) {
            await callMcpRpc(orchEnv!, 'answer_subagent_question', {
              questionId: pending[0]!.id,
              answer: 'Bind to port 4173.',
            });
          }
        }
        return 'injected_mid_turn';
      },
    );

    const session = await createSession(events);
    try {
      // Start an active Orchestrator turn that stays busy (not inside wait_for_subagents)
      const orchTurnPromise = session.handleWebviewMessage({
        type: 'send_chat',
        text: 'Coordinate the work',
        provider: 'claude',
        model: 'claude-model',
        effort: 'high',
        permissionMode: 'read-only',
      });
      await waitFor(() => orchEnv !== undefined);

      // While Orchestrator is mid-turn, a worker asks a question via ask_coordinator
      await session.handleWebviewMessage({
        type: 'spawn_subagent',
        request: {
          role: 'Server Worker',
          provider: 'codex',
          model: 'codex-model',
          effort: 'high',
          prompt: 'Start dev server',
          permissionMode: 'read-only',
          workspaceMode: 'shared',
        },
      });

      // Worker gets answered immediately via live steer BEFORE Orchestrator turn even ends!
      await waitFor(() => subagentAnswer !== undefined);
      expect(steeredMessages.length).toBe(1);
      expect(steeredMessages[0]).toContain('Which port should the dev server bind to?');
      expect(subagentAnswer).toEqual({
        answeredBy: 'coordinator',
        answer: 'Bind to port 4173.',
      });

      releaseOrchestrator();
      await orchTurnPromise;
    } finally {
      await session.dispose();
    }
  });
});
