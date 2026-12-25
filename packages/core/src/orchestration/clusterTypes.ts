import type {
  ApprovalRequest,
  AttachmentRef,
  ClusterNodeInfo,
  EffortLevel,
  LiveUpdateMode,
  LiveUpdateRecord,
  PendingSubagentQuestion,
  ProviderId,
  SpawnSubagentRequest,
  SubagentRun,
} from '@drommedhar/shared';

export interface PatchBundle {
  diff: string;
  changedFiles: string[];
  untrackedFiles: Array<{ relativePath: string; contentBase64: string }>;
}

export interface RemoteSubagentCallbacks {
  onRunUpdate: (patch: Partial<SubagentRun>) => void;
  onStreamDelta: (kind: 'text' | 'thought', delta: string, latestStep?: string) => void;
  onApprovalRequest: (
    request: ApprovalRequest,
    respond: (approved: boolean) => Promise<void>,
  ) => void;
  onSubagentQuestion: (
    question: PendingSubagentQuestion,
    deliverAnswer: (answer: string, answeredBy: 'coordinator' | 'user') => Promise<void>,
  ) => void;
  onTerminal: (finalRun: Partial<SubagentRun> & { status: SubagentRun['status'] }) => void;
}

export interface RemoteClusterRunHandle {
  hostId: string;
  hostname: string;
  remoteRunId: string;
  remoteWorkspaceRoot?: string;
  update: (params: {
    message: string;
    mode: LiveUpdateMode;
    newProvider?: ProviderId;
    newModel?: string;
    newEffort?: EffortLevel;
    attachments?: AttachmentRef[];
  }) => Promise<LiveUpdateRecord['status']>;
  cancel: () => Promise<void>;
  getDiff: () => Promise<string>;
  exportPatchBundle: () => Promise<PatchBundle>;
  applyOnRemote: () => Promise<{ appliedFiles: string[] }>;
}

export interface ClusterExecutor {
  listNodes(): ClusterNodeInfo[];
  resolveTargetNode(
    req: SpawnSubagentRequest,
    localActiveWorkers: number,
  ): ClusterNodeInfo | undefined;
  spawnRemoteSubagent(
    node: ClusterNodeInfo,
    localRunId: string,
    req: SpawnSubagentRequest,
    callbacks: RemoteSubagentCallbacks,
  ): Promise<RemoteClusterRunHandle>;
}
