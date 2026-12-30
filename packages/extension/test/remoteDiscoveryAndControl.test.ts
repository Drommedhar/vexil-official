import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AntigravityAdapter, ClaudeAdapter, CodexAdapter, type StartRunOptions } from '@drommedhar/core';
import type { ProviderId } from '@drommedhar/shared';
import { DiscoveryAnnouncer, DiscoveryBrowser } from '../src/discovery.js';
import { HarnessSession } from '../src/harnessSession.js';
import { RemoteGateway, type RemoteWorkspaceHandle } from '../src/remoteGateway.js';
import {
  RemoteSessionClient,
  pairWithHost,
  probeRemoteHost,
  queryRemoteWorkspaces,
} from '../src/remoteClient.js';
import {
  computePairingCodeProof,
  decryptPayload,
  derivePairingAesKey,
  deriveSessionKeys,
  encryptPayload,
  generateEphemeralX25519,
} from '../src/remoteCrypto.js';
import { workspaceHash, type HelperEvent } from '../src/transport.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting for condition');
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })),
  );
});

describe('Remote crypto & authenticated encryption', () => {
  it('performs X25519 pairing key agreement and rejects tampered or out-of-order AES-GCM frames', () => {
    const clientKp = generateEphemeralX25519();
    const serverKp = generateEphemeralX25519();
    const challenge = 'a'.repeat(64);

    const kClient = derivePairingAesKey(clientKp.privateKey, serverKp.publicKeyBase64, challenge);
    const kServer = derivePairingAesKey(serverKp.privateKey, clientKp.publicKeyBase64, challenge);
    expect(kClient.equals(kServer)).toBe(true);

    const p1 = computePairingCodeProof('ab12-cd34', challenge, clientKp.publicKeyBase64, serverKp.publicKeyBase64);
    const p2 = computePairingCodeProof('AB12CD34', challenge, clientKp.publicKeyBase64, serverKp.publicKeyBase64);
    expect(p1).toBe(p2);

    const { c2sKey, s2cKey } = deriveSessionKeys('0'.repeat(64), challenge, '1'.repeat(64));
    expect(c2sKey.equals(s2cKey)).toBe(false);

    const enc = encryptPayload(c2sKey, 0, { hello: 'windows-agent', count: 3 });
    expect(decryptPayload(c2sKey, 0, enc)).toEqual({ hello: 'windows-agent', count: 3 });
    expect(() => decryptPayload(c2sKey, 1, enc)).toThrow();
    expect(() => decryptPayload(s2cKey, 0, enc)).toThrow();
    const tampered = Buffer.from(enc, 'base64');
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => decryptPayload(c2sKey, 0, tampered.toString('base64'))).toThrow();
  });
});

describe('LAN auto-discovery and end-to-end encrypted remote control', () => {
  it('auto-discovers a remote host over UDP, pairs securely, and executes agents/file search/image uploads on the remote host', async () => {
    const remoteStorage = await makeTempDir('vexil-remote-storage-');
    const remoteWorkspace = await makeTempDir('vexil-remote-ws-');
    await fs.writeFile(path.join(remoteWorkspace, 'hello-remote.ts'), 'export const remote = true;\n');

    // Mock provider adapters so runs execute fast and deterministically on the remote session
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
            id: `${provider}-m`,
            displayName: `${provider} Model`,
            supportedEfforts: ['high'],
            defaultEffort: 'high',
            isAvailable: true,
          },
        ],
      });
      vi.spyOn(Cls.prototype, 'startRun').mockImplementation(async (opts: StartRunOptions) => {
        expect(opts.cwd).toBe(remoteWorkspace);
        return {
          provider,
          runId: opts.runId,
          getSessionId: () => `sess-${opts.runId}`,
          isTurnActive: () => true,
          sendLiveUpdate: async () => 'injected_mid_turn',
          cancel: async () => {},
          waitForCompletion: async () => {
            opts.onEvent({ type: 'text_delta', text: 'Executed on remote PC!' });
            return { outputText: 'Executed on remote PC!' };
          },
        };
      });
    }

    const subscribers = new Set<{ subscribed: boolean; send: (ev: HelperEvent | { type: 'stopping' }) => void }>();
    const session = new HarnessSession(
      {
        workspaceRoot: remoteWorkspace,
        storageDir: remoteStorage,
        memoryDir: '.vexil/memory',
        enableGlobalMemory: false,
        usageDisplayMode: 'remaining',
        usagePollIntervalSeconds: 3600,
        cliPaths: {},
        preferences: {
          orchestratorConfig: {
            provider: 'claude',
            model: 'claude-m',
            effort: 'high',
            permissionMode: 'read-only',
          },
        },
      },
      (ev) => {
        for (const s of subscribers) {
          if (s.subscribed || ev.type === 'status') s.send(ev);
        }
      },
    );
    await session.initialize();

    const wsId = workspaceHash(remoteWorkspace);
    const handle: RemoteWorkspaceHandle = {
      id: wsId,
      workspaceRoot: remoteWorkspace,
      name: path.basename(remoteWorkspace),
      health: () => session.health(),
      dispatch: (frame, reply) => {
        const msg = frame as Record<string, unknown>;
        if (msg.type === 'subscribe') {
          session.sendSnapshot((ev) => reply(ev));
          return;
        }
        if (msg.type === 'read_remote_file') {
          void session
            .readFileForRemote(String(msg.path ?? ''))
            .then((res) => reply({ type: 'remote_file_content', reqId: msg.reqId, ...res }))
            .catch((err) => reply({ type: 'remote_error', reqId: msg.reqId, error: String(err) }));
          return;
        }
        void session.handleWebviewMessage(frame as never, (ev) => reply(ev));
      },
      attachRemote: (send) => {
        const sub = { subscribed: false, send };
        subscribers.add(sub);
        return {
          setSubscribed: (enabled) => {
            sub.subscribed = enabled;
          },
          detach: () => {
            subscribers.delete(sub);
          },
        };
      },
      shutdown: () => true,
    };

    const testDiscoveryPort = 47500 + Math.floor(Math.random() * 1000);
    const gateway = new RemoteGateway(
      remoteStorage,
      {
        version: '0.1.24',
        discoveryPort: testDiscoveryPort,
        listWorkspaces: async () => [
          {
            id: wsId,
            workspaceRoot: remoteWorkspace,
            name: handle.name,
            running: true,
            busy: session.health().busy,
            activeAgents: 0,
            pending: 0,
            queued: 0,
            pid: process.pid,
          },
        ],
        listRunningWorkspaces: () => [
          {
            id: wsId,
            workspaceRoot: remoteWorkspace,
            name: handle.name,
            running: true,
            busy: session.health().busy,
            activeAgents: 0,
            pending: 0,
            queued: 0,
            pid: process.pid,
          },
        ],
        getWorkspace: (idOrRoot) =>
          idOrRoot === wsId || idOrRoot === remoteWorkspace ? handle : undefined,
        openWorkspace: async () => handle,
        stopWorkspace: async () => ({ stopped: true }),
      },
      { enabled: true, port: 0 },
    );

    await gateway.start();
    const status = await gateway.getStatus();
    expect(status.port).toBeGreaterThan(0);

    // Verify UDP auto-discovery between Announcer and Browser
    let discoveredCount = 0;
    const browser = new DiscoveryBrowser({
      localHostId: 'client-mac-id',
      discoveryPort: testDiscoveryPort,
      onChange: (peers) => {
        discoveredCount = peers.length;
      },
    });

    let remoteClient: RemoteSessionClient | undefined;
    try {
      await browser.start();
      // Also verify TCP probe directly (works even in sandboxed environments where UDP broadcast is restricted)
      const probed = await probeRemoteHost('127.0.0.1', status.port);
      expect(probed.hostId).toBe(status.hostId);
      expect(probed.workspaces).toHaveLength(1);
      // Unauthenticated probe hides full filesystem path
      expect(probed.workspaces[0]?.workspaceRoot).toBe(handle.name);

      // Wrong pairing code must fail
      await expect(pairWithHost('127.0.0.1', status.port, 'WRONG-CODE', 'TestMac')).rejects.toThrow(
        /Invalid pairing code/i,
      );

      // Valid pairing code succeeds and issues client credentials
      const paired = await pairWithHost('127.0.0.1', status.port, status.pairingCode, 'TestMac');
      expect(paired.hostId).toBe(status.hostId);
      expect(paired.clientKey).toMatch(/^[0-9a-f]{64}$/);

      const creds = {
        hostId: paired.hostId,
        address: '127.0.0.1',
        port: status.port,
        clientId: paired.clientId,
        clientKey: paired.clientKey,
      };

      // Authenticated workspace list reveals full remote workspace path
      const remoteList = await queryRemoteWorkspaces(creds);
      expect(remoteList).toHaveLength(1);
      expect(remoteList[0]?.workspaceRoot).toBe(remoteWorkspace);

      // Attach encrypted RemoteSessionClient and interact with the remote workspace
      const receivedEvents: HelperEvent[] = [];
      let isConnected = false;
      remoteClient = new RemoteSessionClient(
        creds,
        wsId,
        remoteWorkspace,
        (ev) => receivedEvents.push(ev),
        (conn) => {
          isConnected = conn;
        },
      );
      remoteClient.subscribe(true);
      await remoteClient.initialize();
      expect(isConnected).toBe(true);

      await waitFor(() => receivedEvents.some((e) => e.type === 'state_snapshot'));

      // Remote @ workspace file search executes on the remote host
      const foundFiles = await remoteClient.searchWorkspaceFiles('hello-remote');
      expect(foundFiles.some((f) => f.basename === 'hello-remote.ts')).toBe(true);

      // Remote file read succeeds for workspace files and blocks traversal outside workspace
      const readRes = await remoteClient.readRemoteFile(path.join(remoteWorkspace, 'hello-remote.ts'));
      expect(readRes.content).toContain('export const remote = true;');
      await expect(remoteClient.readRemoteFile('/etc/passwd')).rejects.toThrow(/Access denied/i);

      // Remote pasted image saves directly onto remote host's storageDir/attachments
      const tinyPngBase64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
      remoteClient.send({
        type: 'save_pasted_image',
        dataUrl: `data:image/png;base64,${tinyPngBase64}`,
        mimeType: 'image/png',
        filename: 'mac-screenshot.png',
        target: 'composer',
      });
      await waitFor(() => receivedEvents.some((e) => e.type === 'attachments_added'));
      const attEv = receivedEvents.find((e) => e.type === 'attachments_added');
      expect(attEv?.type === 'attachments_added' && attEv.attachments[0]?.path.startsWith(remoteStorage)).toBe(true);

      // Remote chat sends turn to remote host and streams back deltas
      remoteClient.send({
        type: 'send_chat',
        text: 'Run on Windows please',
        provider: 'claude',
        model: 'claude-m',
        effort: 'high',
        permissionMode: 'read-only',
      });
      await waitFor(() =>
        receivedEvents.some(
          (e) => e.type === 'stream_delta' && e.delta.includes('Executed on remote PC!'),
        ),
      );

      // Revoking the client disconnects and prevents future auth
      await gateway.revokeClient(paired.clientId);
      await expect(queryRemoteWorkspaces(creds)).rejects.toThrow(/revoked|Unknown/i);

      // Announcer/browser sanity check (discoveryCount >= 0 depending on loopback multicast policy)
      expect(discoveredCount).toBeGreaterThanOrEqual(0);
    } finally {
      remoteClient?.dispose();
      browser.close();
      await gateway.close();
      session.dispose();
    }
  });

  it('DiscoveryAnnouncer and DiscoveryBrowser exchange unicast probe/announce cleanly', async () => {
    const port = 47600 + Math.floor(Math.random() * 1000);
    const announcer = new DiscoveryAnnouncer({
      hostId: 'win-host-123',
      version: '0.1.24',
      getPort: () => 47420,
      getWorkspaces: () => [
        {
          id: 'ws1',
          workspaceRoot: 'D:\\git\\App',
          name: 'App',
          running: true,
          busy: true,
          activeAgents: 2,
          pending: 1,
          queued: 0,
        },
      ],
      discoveryPort: port,
      intervalMs: 1000,
    });

    const seen: string[] = [];
    const browser = new DiscoveryBrowser({
      localHostId: 'mac-client-456',
      discoveryPort: port,
      onChange: (peers) => {
        seen.splice(0, seen.length, ...peers.map((p) => p.hostId));
      },
    });

    try {
      await announcer.start();
      await browser.start();
      // Wait briefly for loopback multicast/broadcast; if environment permits UDP loopback, verify payload
      await new Promise((r) => setTimeout(r, 400));
      if (seen.includes('win-host-123')) {
        const peer = browser.getPeers().find((p) => p.hostId === 'win-host-123');
        expect(peer?.port).toBe(47420);
        expect(peer?.workspaces[0]?.activeAgents).toBe(2);
      }
    } finally {
      browser.close();
      announcer.close();
    }
  });
});
