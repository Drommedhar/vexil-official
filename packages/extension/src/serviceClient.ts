import type { HostNetworkStatus, RemoteWorkspaceSummary } from '@drommedhar/shared';
import { connect } from './connection.js';
import { serviceEndpoint, sendFrame } from './transport.js';

export async function attachWorkspace(storageDir: string, workspaceRoot: string): Promise<boolean> {
  const address = await serviceEndpoint(storageDir);
  try {
    const socket = await connect(address, () => {});
    sendFrame(socket, { workspaceRoot });
    socket.end();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') return false;
    throw error;
  }
}

export async function callServiceControl<T = Record<string, unknown>>(
  storageDir: string,
  request: Record<string, unknown>,
  timeoutMs = 4000,
): Promise<T | undefined> {
  const address = await serviceEndpoint(storageDir);
  return new Promise<T | undefined>((resolve, reject) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;
    let sockRef: Awaited<ReturnType<typeof connect>> | undefined;

    const finish = (err?: Error, val?: T) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sockRef?.destroy();
      if (err) reject(err);
      else resolve(val);
    };

    timer = setTimeout(() => finish(new Error('Service control request timed out')), timeoutMs);

    void connect(address, (event) => {
      finish(undefined, event as unknown as T);
    })
      .then((socket) => {
        sockRef = socket;
        socket.once('close', () => finish(undefined, undefined));
        sendFrame(socket, request);
      })
      .catch((error) => {
        if ((error as NodeJS.ErrnoException).code === 'ECONNREFUSED') {
          finish(undefined, undefined);
          return;
        }
        finish(error instanceof Error ? error : new Error(String(error)));
      });
  });
}

export async function getLocalNetworkStatus(storageDir: string): Promise<HostNetworkStatus | undefined> {
  const res = await callServiceControl<{ type?: string; status?: HostNetworkStatus }>(storageDir, {
    type: 'get_network_status',
  });
  return res?.status;
}

export async function updateLocalNetworkConfig(
  storageDir: string,
  patch: { enabled?: boolean; port?: number; pairingEnabled?: boolean },
): Promise<HostNetworkStatus | undefined> {
  const res = await callServiceControl<{ type?: string; status?: HostNetworkStatus }>(storageDir, {
    type: 'update_network_config',
    ...patch,
  });
  return res?.status;
}

export async function regenerateLocalPairingCode(
  storageDir: string,
): Promise<HostNetworkStatus | undefined> {
  const res = await callServiceControl<{ type?: string; status?: HostNetworkStatus }>(storageDir, {
    type: 'regenerate_pairing_code',
  });
  return res?.status;
}

export async function revokeLocalClient(
  storageDir: string,
  clientId: string,
): Promise<HostNetworkStatus | undefined> {
  const res = await callServiceControl<{ type?: string; status?: HostNetworkStatus }>(storageDir, {
    type: 'revoke_client',
    clientId,
  });
  return res?.status;
}

export async function listLocalWorkspaces(
  storageDir: string,
): Promise<RemoteWorkspaceSummary[] | undefined> {
  const res = await callServiceControl<{ type?: string; workspaces?: RemoteWorkspaceSummary[] }>(
    storageDir,
    { type: 'list_workspaces' },
  );
  return res?.workspaces;
}
