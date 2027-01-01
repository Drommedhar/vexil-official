import type {
  AttachmentRef,
  EffortLevel,
  LiveUpdateMode,
  ModelDescriptor,
  PermissionMode,
  ProviderId,
  ProviderQuotaSnapshot,
  SubagentTodoItem,
  ToolCallRecord,
} from '@drommedhar/shared';

export interface ProviderCliPaths {
  codex?: string;
  claude?: string;
  antigravity?: string;
}

export interface ProviderDiscoveryResult {
  snapshot: ProviderQuotaSnapshot;
  models: ModelDescriptor[];
}

export type StreamedRunEvent =
  | { type: 'session_init'; sessionId: string }
  | { type: 'text_delta'; text: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'plan_updated'; todos: SubagentTodoItem[] }
  | { type: 'tool_start'; toolCall: ToolCallRecord }
  | { type: 'tool_result'; toolId: string; status: 'completed' | 'failed'; resultPreview: string }
  | {
      type: 'approval_request';
      approvalId: string;
      toolName: string;
      summary: string;
      argsPreview: string;
      respond: (approved: boolean) => Promise<void>;
    }
  | { type: 'rate_limit_update'; snapshot: Partial<ProviderQuotaSnapshot>; raw?: unknown }
  /** The provider summarized its history, so earlier injected instructions may be gone. */
  | { type: 'context_compacted' }
  | { type: 'turn_completed'; finalText?: string }
  | { type: 'error'; message: string };

export interface StartRunOptions {
  runId: string;
  model: string;
  effort: EffortLevel;
  prompt: string;
  systemPrompt?: string;
  cwd: string;
  addDirs?: string[];
  attachments?: AttachmentRef[];
  permissionMode: PermissionMode;
  /** When true (Strict Orchestrator Mode), strip/deny code-edit and shell execution tools so the run can only coordinate and delegate. */
  restrictToCoordination?: boolean;
  mcpServerScriptPath?: string;
  mcpServerEnv?: Record<string, string>;
  resumeSessionId?: string;
  accountName?: string;
  allowAccount?: (result: ProviderDiscoveryResult) => boolean;
  onAccountSelected?: (name: string) => void;
  claudeQuotaCacheFile?: string;
  claudeStatusLineScriptPath?: string;
  onEvent: (event: StreamedRunEvent) => void;
}

export interface LiveRunHandle {
  readonly provider: ProviderId;
  readonly runId: string;
  getSessionId(): string | undefined;
  isTurnActive(): boolean;
  sendLiveUpdate(params: {
    message: string;
    mode: LiveUpdateMode;
    newModel?: string;
    newEffort?: EffortLevel;
    attachments?: AttachmentRef[];
  }): Promise<'injected_mid_turn' | 'interrupted_and_resumed' | 'delivered_next_turn'>;
  cancel(): Promise<void>;
  waitForCompletion(): Promise<{ outputText: string; sessionId?: string }>;
}

export interface ProviderAdapter {
  readonly provider: ProviderId;
  discover(options?: { allowProbe?: boolean }): Promise<ProviderDiscoveryResult>;
  startRun(options: StartRunOptions): Promise<LiveRunHandle>;
  sessionReady?(sessionId: string, model: string): boolean;
  nextAccount?(
    model: string,
    excluded: ReadonlySet<string>,
    allow?: StartRunOptions['allowAccount'],
  ): string | undefined;
  prepareForCliUpdate?(): Promise<void>;
  onCliUpdated?(): void;
  dispose(): Promise<void>;
}
