import dgram, { type RemoteInfo, type Socket as UdpSocket } from 'node:dgram';
import os from 'node:os';
import type { RemotePlatform, RemoteWorkspaceSummary } from '@drommedhar/shared';
import {
  DISCOVERY_MULTICAST_ADDR,
  DISCOVERY_PORT,
  getBroadcastTargets,
  getLanAddresses,
  normalizePlatform,
} from './networkConfig.js';

export const DISCOVERY_PROTO = 'vexil-discovery/1';

export interface DiscoveryAnnouncement {
  proto: typeof DISCOVERY_PROTO;
  kind: 'announce' | 'goodbye';
  hostId: string;
  hostname: string;
  platform: RemotePlatform;
  version: string;
  port: number;
  addresses: string[];
  workspaces: RemoteWorkspaceSummary[];
  ts: number;
}

interface DiscoveryProbe {
  proto: typeof DISCOVERY_PROTO;
  kind: 'probe';
  senderHostId?: string;
}

export interface DiscoveredPeerEntry {
  hostId: string;
  hostname: string;
  platform: RemotePlatform;
  version: string;
  address: string;
  addresses: string[];
  port: number;
  workspaces: RemoteWorkspaceSummary[];
  lastSeenMs: number;
}

export interface DiscoveryAnnouncerOptions {
  hostId: string;
  version: string;
  getPort: () => number;
  getWorkspaces: () => RemoteWorkspaceSummary[];
  multicastAddr?: string;
  discoveryPort?: number;
  intervalMs?: number;
}

export class DiscoveryAnnouncer {
  private socket?: UdpSocket;
  private timer?: NodeJS.Timeout;
  private debounceTimer?: NodeJS.Timeout;
  private closed = false;
  private readonly multicastAddr: string;
  private readonly discoveryPort: number;
  private readonly intervalMs: number;

  constructor(private readonly opts: DiscoveryAnnouncerOptions) {
    this.multicastAddr = opts.multicastAddr ?? DISCOVERY_MULTICAST_ADDR;
    this.discoveryPort = opts.discoveryPort ?? DISCOVERY_PORT;
    this.intervalMs = opts.intervalMs ?? 10_000;
  }

  async start(): Promise<void> {
    if (this.closed || this.socket) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = sock;

    sock.on('error', (err) => {
      console.warn('[vexil-discovery] announcer socket error:', err.message);
    });

    sock.on('message', (msg, rinfo) => {
      this.handleMessage(msg, rinfo);
    });

    await new Promise<void>((resolve) => {
      const onError = () => {
        sock.off('listening', onListening);
        // Fallback: bind ephemeral port so we can still broadcast announcements
        try {
          sock.bind(0, () => resolve());
        } catch {
          resolve();
        }
      };
      const onListening = () => {
        sock.off('error', onError);
        resolve();
      };
      sock.once('error', onError);
      sock.once('listening', onListening);
      try {
        sock.bind(this.discoveryPort);
      } catch {
        onError();
      }
    });

    try {
      sock.setBroadcast(true);
      sock.setMulticastTTL(2);
      sock.setMulticastLoopback(true);
    } catch {
      // Best-effort socket flags.
    }

    this.joinMulticast(sock);
    this.broadcast('announce');

    this.timer = setInterval(() => {
      this.broadcast('announce');
    }, this.intervalMs);
    this.timer.unref?.();
  }

  notifyChange(): void {
    if (this.closed || !this.socket) return;
    clearTimeout(this.debounceTimer);
    this.debounceTimer = setTimeout(() => {
      this.broadcast('announce');
    }, 300);
    this.debounceTimer.unref?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.timer);
    clearTimeout(this.debounceTimer);
    if (this.socket) {
      try {
        this.broadcast('goodbye');
      } catch {
        // Ignore goodbye send error.
      }
      try {
        this.socket.close();
      } catch {
        // Ignore close error.
      }
      this.socket = undefined;
    }
  }

  private joinMulticast(sock: UdpSocket): void {
    const lanAddrs = getLanAddresses();
    if (lanAddrs.length === 0) {
      try {
        sock.addMembership(this.multicastAddr);
      } catch {
        // Ignore multicast membership errors in isolated environments.
      }
      return;
    }
    for (const addr of lanAddrs) {
      try {
        sock.addMembership(this.multicastAddr, addr);
      } catch {
        // Some virtual interfaces reject multicast membership.
      }
    }
  }

  private buildPayload(kind: 'announce' | 'goodbye'): Buffer | undefined {
    const port = this.opts.getPort();
    if (port <= 0) return undefined;
    const workspaces = this.opts.getWorkspaces().map((w) => ({
      ...w,
      // Keep unauthenticated LAN broadcast minimal: hide full filesystem path until paired.
      workspaceRoot: w.name,
    }));
    const packet: DiscoveryAnnouncement = {
      proto: DISCOVERY_PROTO,
      kind,
      hostId: this.opts.hostId,
      hostname: os.hostname(),
      platform: normalizePlatform(process.platform),
      version: this.opts.version,
      port,
      addresses: getLanAddresses(),
      workspaces,
      ts: Date.now(),
    };
    return Buffer.from(JSON.stringify(packet), 'utf8');
  }

  private broadcast(kind: 'announce' | 'goodbye'): void {
    const sock = this.socket;
    if (!sock || this.closed) return;
    const payload = this.buildPayload(kind);
    if (!payload) return;

    try {
      sock.send(payload, this.discoveryPort, this.multicastAddr);
    } catch {
      // Ignore multicast send failures.
    }

    for (const target of getBroadcastTargets()) {
      try {
        sock.send(payload, this.discoveryPort, target);
      } catch {
        // Ignore per-interface broadcast failures.
      }
    }
  }

  private handleMessage(buf: Buffer, rinfo: RemoteInfo): void {
    if (this.closed || !this.socket) return;
    try {
      const msg = JSON.parse(buf.toString('utf8')) as Partial<DiscoveryProbe>;
      if (msg.proto !== DISCOVERY_PROTO || msg.kind !== 'probe') return;
      if (msg.senderHostId && msg.senderHostId === this.opts.hostId) return;
      const payload = this.buildPayload('announce');
      if (!payload) return;
      this.socket.send(payload, rinfo.port, rinfo.address);
    } catch {
      // Ignore malformed UDP datagrams.
    }
  }
}

export interface DiscoveryBrowserOptions {
  localHostId: string;
  onChange: (peers: DiscoveredPeerEntry[]) => void;
  multicastAddr?: string;
  discoveryPort?: number;
  ttlMs?: number;
  includeSelf?: boolean;
}

export class DiscoveryBrowser {
  private socket?: UdpSocket;
  private pruneTimer?: NodeJS.Timeout;
  private readonly peers = new Map<string, DiscoveredPeerEntry>();
  private closed = false;
  private readonly multicastAddr: string;
  private readonly discoveryPort: number;
  private readonly ttlMs: number;

  constructor(private readonly opts: DiscoveryBrowserOptions) {
    this.multicastAddr = opts.multicastAddr ?? DISCOVERY_MULTICAST_ADDR;
    this.discoveryPort = opts.discoveryPort ?? DISCOVERY_PORT;
    this.ttlMs = opts.ttlMs ?? 35_000;
  }

  async start(): Promise<void> {
    if (this.closed || this.socket) return;
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = sock;

    sock.on('error', (err) => {
      console.warn('[vexil-discovery] browser socket error:', err.message);
    });

    sock.on('message', (msg, rinfo) => {
      this.handleMessage(msg, rinfo);
    });

    await new Promise<void>((resolve) => {
      const onError = () => {
        sock.off('listening', onListening);
        try {
          sock.bind(0, () => resolve());
        } catch {
          resolve();
        }
      };
      const onListening = () => {
        sock.off('error', onError);
        resolve();
      };
      sock.once('error', onError);
      sock.once('listening', onListening);
      try {
        sock.bind(this.discoveryPort);
      } catch {
        onError();
      }
    });

    try {
      sock.setBroadcast(true);
      sock.setMulticastTTL(2);
      sock.setMulticastLoopback(true);
    } catch {
      // Best-effort socket flags.
    }

    const lanAddrs = getLanAddresses();
    if (lanAddrs.length === 0) {
      try {
        sock.addMembership(this.multicastAddr);
      } catch {
        // Ignore.
      }
    } else {
      for (const addr of lanAddrs) {
        try {
          sock.addMembership(this.multicastAddr, addr);
        } catch {
          // Ignore.
        }
      }
    }

    this.scan();

    this.pruneTimer = setInterval(() => {
      const now = Date.now();
      let changed = false;
      for (const [id, peer] of this.peers) {
        if (now - peer.lastSeenMs > this.ttlMs) {
          this.peers.delete(id);
          changed = true;
        }
      }
      if (changed) this.emit();
    }, 5_000);
    this.pruneTimer.unref?.();
  }

  scan(): void {
    const sock = this.socket;
    if (!sock || this.closed) return;
    const probe: DiscoveryProbe = {
      proto: DISCOVERY_PROTO,
      kind: 'probe',
      senderHostId: this.opts.includeSelf ? undefined : this.opts.localHostId,
    };
    const payload = Buffer.from(JSON.stringify(probe), 'utf8');

    try {
      sock.send(payload, this.discoveryPort, this.multicastAddr);
    } catch {
      // Ignore.
    }

    for (const target of getBroadcastTargets()) {
      try {
        sock.send(payload, this.discoveryPort, target);
      } catch {
        // Ignore.
      }
    }
  }

  getPeers(): DiscoveredPeerEntry[] {
    return [...this.peers.values()].sort((a, b) => a.hostname.localeCompare(b.hostname));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pruneTimer);
    if (this.socket) {
      try {
        this.socket.close();
      } catch {
        // Ignore.
      }
      this.socket = undefined;
    }
  }

  private handleMessage(buf: Buffer, rinfo: RemoteInfo): void {
    if (this.closed) return;
    try {
      const msg = JSON.parse(buf.toString('utf8')) as Partial<DiscoveryAnnouncement>;
      if (msg.proto !== DISCOVERY_PROTO) return;
      if (!msg.hostId || typeof msg.hostId !== 'string') return;
      if (!this.opts.includeSelf && msg.hostId === this.opts.localHostId) return;

      if (msg.kind === 'goodbye') {
        if (this.peers.delete(msg.hostId)) {
          this.emit();
        }
        return;
      }

      if (msg.kind !== 'announce' || typeof msg.port !== 'number' || msg.port <= 0) return;

      const advertised = Array.isArray(msg.addresses)
        ? msg.addresses.filter((a): a is string => typeof a === 'string' && a.length > 0)
        : [];
      const primaryAddr = rinfo.address || advertised[0] || '';
      if (!primaryAddr) return;
      const addresses = Array.from(new Set([primaryAddr, ...advertised]));

      const workspaces: RemoteWorkspaceSummary[] = Array.isArray(msg.workspaces)
        ? msg.workspaces
            .filter((w): w is RemoteWorkspaceSummary => Boolean(w && typeof w.id === 'string'))
            .map((w) => ({
              id: w.id,
              workspaceRoot: typeof w.workspaceRoot === 'string' ? w.workspaceRoot : w.name,
              name: typeof w.name === 'string' ? w.name : w.id,
              running: w.running !== false,
              busy: Boolean(w.busy),
              activeAgents: Number(w.activeAgents) || 0,
              pending: Number(w.pending) || 0,
              queued: Number(w.queued) || 0,
              pid: typeof w.pid === 'number' ? w.pid : undefined,
            }))
        : [];

      const entry: DiscoveredPeerEntry = {
        hostId: msg.hostId,
        hostname: typeof msg.hostname === 'string' && msg.hostname ? msg.hostname : primaryAddr,
        platform: normalizePlatform(typeof msg.platform === 'string' ? msg.platform : 'unknown'),
        version: typeof msg.version === 'string' ? msg.version : 'unknown',
        address: primaryAddr,
        addresses,
        port: msg.port,
        workspaces,
        lastSeenMs: Date.now(),
      };

      const prev = this.peers.get(msg.hostId);
      this.peers.set(msg.hostId, entry);

      const changed =
        !prev ||
        prev.hostname !== entry.hostname ||
        prev.address !== entry.address ||
        prev.port !== entry.port ||
        prev.version !== entry.version ||
        JSON.stringify(prev.workspaces) !== JSON.stringify(entry.workspaces);

      if (changed) this.emit();
    } catch {
      // Ignore malformed UDP datagrams.
    }
  }

  private emit(): void {
    this.opts.onChange(this.getPeers());
  }
}
