import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteFile } from '@drommedhar/core';
import type { HostNetworkStatus, RemotePlatform, TrustedClientInfo } from '@drommedhar/shared';

export const DEFAULT_NETWORK_PORT = 47420;
export const DISCOVERY_MULTICAST_ADDR = '239.255.77.76';
export const DISCOVERY_PORT = 47421;

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export interface PersistedNetworkConfig {
  version: 1;
  hostId: string;
  enabled: boolean;
  port: number;
  pairingEnabled: boolean;
  pairingCode: string;
}

export interface StoredClientRecord {
  clientId: string;
  clientName: string;
  clientKey: string;
  pairedAt: string;
  lastSeenAt?: string;
}

export interface StoredTrustedHost {
  hostId: string;
  hostname: string;
  platform: RemotePlatform;
  address: string;
  addresses: string[];
  port: number;
  clientId: string;
  clientKey: string;
  manual: boolean;
  pairedAt: string;
  lastConnectedAt?: string;
}

export function normalizePlatform(raw: string): RemotePlatform {
  if (raw === 'win32' || raw === 'darwin' || raw === 'linux') return raw;
  return 'unknown';
}

export function generatePairingCode(): string {
  const bytes = randomBytes(8);
  let chars = '';
  for (let i = 0; i < 8; i++) {
    chars += CODE_ALPHABET[bytes[i]! % CODE_ALPHABET.length];
  }
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function normalizePairingCode(raw: string): string {
  return raw.toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function getLanAddresses(): string[] {
  const ifaces = os.networkInterfaces();
  const ips: string[] = [];
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (entry.address.startsWith('169.254.')) continue; // skip link-local APIPA
      if (!ips.includes(entry.address)) ips.push(entry.address);
    }
  }
  return ips;
}

export function getBroadcastTargets(): string[] {
  const ifaces = os.networkInterfaces();
  const targets = new Set<string>(['255.255.255.255']);
  for (const entries of Object.values(ifaces)) {
    if (!entries) continue;
    for (const entry of entries) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      if (!entry.netmask) continue;
      const ipParts = entry.address.split('.').map(Number);
      const maskParts = entry.netmask.split('.').map(Number);
      if (ipParts.length !== 4 || maskParts.length !== 4) continue;
      const bcast = ipParts
        .map((octet, idx) => (octet | (~maskParts[idx]! & 0xff)) & 0xff)
        .join('.');
      targets.add(bcast);
    }
  }
  return [...targets];
}

export class NetworkStore {
  private readonly dir: string;
  private readonly configFile: string;
  private readonly clientsFile: string;
  private readonly trustedHostsFile: string;

  constructor(storageDir: string) {
    this.dir = path.join(storageDir, 'network');
    this.configFile = path.join(this.dir, 'config.json');
    this.clientsFile = path.join(this.dir, 'clients.json');
    this.trustedHostsFile = path.join(this.dir, 'trusted-hosts.json');
  }

  async loadConfig(defaults?: { enabled?: boolean; port?: number }): Promise<PersistedNetworkConfig> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    try {
      const raw = JSON.parse(await fs.readFile(this.configFile, 'utf8')) as Partial<PersistedNetworkConfig>;
      if (raw && typeof raw.hostId === 'string' && raw.hostId.length >= 8) {
        const config: PersistedNetworkConfig = {
          version: 1,
          hostId: raw.hostId,
          enabled: typeof raw.enabled === 'boolean' ? raw.enabled : (defaults?.enabled ?? true),
          port: typeof raw.port === 'number' && raw.port >= 1024 && raw.port <= 65535
            ? raw.port
            : (defaults?.port ?? DEFAULT_NETWORK_PORT),
          pairingEnabled: typeof raw.pairingEnabled === 'boolean' ? raw.pairingEnabled : true,
          pairingCode: typeof raw.pairingCode === 'string' && normalizePairingCode(raw.pairingCode).length >= 6
            ? raw.pairingCode
            : generatePairingCode(),
        };
        return config;
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[vexil-network] Failed to read network config, recreating:', err);
      }
    }

    const fresh: PersistedNetworkConfig = {
      version: 1,
      hostId: randomUUID(),
      enabled: defaults?.enabled ?? true,
      port: defaults?.port ?? DEFAULT_NETWORK_PORT,
      pairingEnabled: true,
      pairingCode: generatePairingCode(),
    };
    await this.saveConfig(fresh);
    return fresh;
  }

  async saveConfig(config: PersistedNetworkConfig): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.configFile, JSON.stringify(config, null, 2), { mode: 0o600 });
  }

  async loadClients(): Promise<StoredClientRecord[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.clientsFile, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (c): c is StoredClientRecord =>
            Boolean(c && typeof c.clientId === 'string' && typeof c.clientKey === 'string'),
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[vexil-network] Failed to read clients.json:', err);
      }
    }
    return [];
  }

  async saveClients(clients: StoredClientRecord[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.clientsFile, JSON.stringify(clients, null, 2), { mode: 0o600 });
  }

  async registerClient(clientName: string): Promise<StoredClientRecord> {
    const clients = await this.loadClients();
    const record: StoredClientRecord = {
      clientId: randomUUID(),
      clientName: clientName.trim().slice(0, 80) || 'Vexil Client',
      clientKey: randomBytes(32).toString('hex'),
      pairedAt: new Date().toISOString(),
      lastSeenAt: new Date().toISOString(),
    };
    clients.push(record);
    await this.saveClients(clients);
    return record;
  }

  async findClient(clientId: string): Promise<StoredClientRecord | undefined> {
    const clients = await this.loadClients();
    return clients.find((c) => c.clientId === clientId);
  }

  async touchClient(clientId: string): Promise<void> {
    const clients = await this.loadClients();
    const target = clients.find((c) => c.clientId === clientId);
    if (!target) return;
    target.lastSeenAt = new Date().toISOString();
    await this.saveClients(clients);
  }

  async revokeClient(clientId: string): Promise<boolean> {
    const clients = await this.loadClients();
    const next = clients.filter((c) => c.clientId !== clientId);
    if (next.length === clients.length) return false;
    await this.saveClients(next);
    return true;
  }

  async buildStatus(
    config: PersistedNetworkConfig,
    boundPort: number,
  ): Promise<HostNetworkStatus> {
    const clients = await this.loadClients();
    const trustedClients: TrustedClientInfo[] = clients.map((c) => ({
      clientId: c.clientId,
      clientName: c.clientName,
      pairedAt: c.pairedAt,
      lastSeenAt: c.lastSeenAt,
    }));
    return {
      enabled: config.enabled,
      hostId: config.hostId,
      hostname: os.hostname(),
      platform: normalizePlatform(process.platform),
      port: boundPort,
      configuredPort: config.port,
      addresses: getLanAddresses(),
      pairingCode: config.pairingCode,
      pairingEnabled: config.pairingEnabled,
      trustedClients,
    };
  }

  async loadTrustedHosts(): Promise<StoredTrustedHost[]> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.trustedHostsFile, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (h): h is StoredTrustedHost =>
            Boolean(h && typeof h.hostId === 'string' && typeof h.clientKey === 'string'),
        );
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.warn('[vexil-network] Failed to read trusted-hosts.json:', err);
      }
    }
    return [];
  }

  async saveTrustedHosts(hosts: StoredTrustedHost[]): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    await atomicWriteFile(this.trustedHostsFile, JSON.stringify(hosts, null, 2), { mode: 0o600 });
  }

  async upsertTrustedHost(host: StoredTrustedHost): Promise<void> {
    const hosts = await this.loadTrustedHosts();
    const idx = hosts.findIndex((h) => h.hostId === host.hostId);
    if (idx >= 0) {
      hosts[idx] = host;
    } else {
      hosts.push(host);
    }
    await this.saveTrustedHosts(hosts);
  }

  async getTrustedHost(hostId: string): Promise<StoredTrustedHost | undefined> {
    const hosts = await this.loadTrustedHosts();
    return hosts.find((h) => h.hostId === hostId);
  }

  async removeTrustedHost(hostId: string): Promise<boolean> {
    const hosts = await this.loadTrustedHosts();
    const next = hosts.filter((h) => h.hostId !== hostId);
    if (next.length === hosts.length) return false;
    await this.saveTrustedHosts(next);
    return true;
  }
}
