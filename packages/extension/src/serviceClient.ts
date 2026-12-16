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
