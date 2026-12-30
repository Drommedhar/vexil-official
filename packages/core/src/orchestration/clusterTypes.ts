import type {
  ApprovalRequest,
  AttachmentRef,
  ClusterNodeInfo,
  EffortLevel,
  LiveUpdateMode,
  LiveUpdateRecord,
  PendingSubagentQuestion,
  ProviderId,
  SharedFolderGrant,
  SpawnSubagentRequest,
  SubagentRun,
} from '@drommedhar/shared';

export interface PatchBundle {
  diff: string;
  changedFiles: string[];
  /** The diff as a file, instead of `diff`, when it is large. */
  diffFile?: string;
  /** Small files travel inline, large ones as a path to copy from. */
  untrackedFiles: Array<{ relativePath: string; contentBase64?: string; sourcePath?: string }>;
  /** Holds files made for this bundle; whoever uses the bundle deletes it. */
  tempDir?: string;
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
  /** Peer messaging and shared memory calls from the remote agent, answered by this coordinator. */
  onToolCall: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  onTerminal: (finalRun: Partial<SubagentRun> & { status: SubagentRun['status'] }) => void;
  /** The other PC went away while the run was active, for example because its Vexil is being updated. */
  onConnectionLost: () => void;
}

/** Lets the executor run a remote subagent inside a folder of this PC. All paths are local. */
export interface SharedFolderPlan {
  /** Folder to share, resolved before anything is created. */
  root: () => Promise<string>;
  /** Called once the remote PC has mounted the folder; creates the worktree if one is wanted. */
  prepare: () => Promise<{ cwd: string; writablePaths: string[]; memoryBriefing: string }>;
}

export interface RemoteClusterRunHandle {
  hostId: string;
  hostname: string;
  remoteRunId: string;
  remoteWorkspaceRoot?: string;
  /** False once the connection of the run is gone; a finished run then has to be started again. */
  isConnected: () => boolean;
  /** The subagent works in this PC's folder instead of a copy on the remote PC. */
  sharedFolder?: boolean;
  update: (params: {
    message: string;
    mode: LiveUpdateMode;
    newProvider?: ProviderId;
    newModel?: string;
    newEffort?: EffortLevel;
    attachments?: AttachmentRef[];
    /** More folders of this PC to share with the subagent. */
    sharedFolders?: SharedFolderGrant[];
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
    localCap?: number,
  ): ClusterNodeInfo | undefined;
  spawnRemoteSubagent(
    node: ClusterNodeInfo,
    localRunId: string,
    req: SpawnSubagentRequest,
    callbacks: RemoteSubagentCallbacks,
    sharedFolder?: SharedFolderPlan,
    /** Earlier run on that PC which this one continues. */
    resumeRemoteRunId?: string,
  ): Promise<RemoteClusterRunHandle>;
}
