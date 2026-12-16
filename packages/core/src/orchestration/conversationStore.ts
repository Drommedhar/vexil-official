import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ChatConversationSchema,
  type ChatConversation,
  type ChatConversationMeta,
  type ChatMessage,
} from '@drommedhar/shared';
import { atomicWriteFile } from '../process/atomicFile.js';

export class ConversationStore {
  private readonly dir: string;

  constructor(baseStorageDir: string, workspaceRoot: string) {
    const wsHash = crypto
      .createHash('sha256')
      .update(path.resolve(workspaceRoot).toLowerCase())
      .digest('hex')
      .slice(0, 16);
    this.dir = path.join(baseStorageDir, 'conversations', wsHash);
  }

  get storageDir(): string {
    return this.dir;
  }

  createEmpty(title = 'New Chat'): ChatConversation {
    const now = new Date().toISOString();
    const id = `conv-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
    return {
      meta: {
        id,
        title,
        createdAt: now,
        updatedAt: now,
        messageCount: 0,
        preview: '',
      },
      messages: [],
      orchestratorSessionByProvider: {},
    };
  }

  async list(): Promise<ChatConversationMeta[]> {
    let entries;
    try {
      entries = await fs.readdir(this.dir, { withFileTypes: true });
    } catch {
      return [];
    }

    const metas: ChatConversationMeta[] = [];
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
      try {
        const raw = await fs.readFile(path.join(this.dir, entry.name), 'utf8');
        const parsed = ChatConversationSchema.safeParse(JSON.parse(raw));
        if (parsed.success) {
          metas.push(parsed.data.meta);
        }
      } catch {
        // Skip corrupted file cleanly.
      }
    }

    return metas.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async load(id: string): Promise<ChatConversation | undefined> {
    const filePath = this.filePathFor(id);
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      const parsed = ChatConversationSchema.safeParse(JSON.parse(raw));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async save(conversation: ChatConversation): Promise<void> {
    const updated = refreshConversationMeta(conversation);
    const filePath = this.filePathFor(updated.meta.id);
    await atomicWriteFile(filePath, JSON.stringify(updated, null, 2));
  }

  async rename(id: string, title: string): Promise<ChatConversation | undefined> {
    const conv = await this.load(id);
    if (!conv) return undefined;
    conv.meta.title = title.trim() || conv.meta.title;
    conv.meta.updatedAt = new Date().toISOString();
    await this.save(conv);
    return conv;
  }

  async delete(id: string): Promise<void> {
    try {
      await fs.unlink(this.filePathFor(id));
    } catch {
      // Already deleted.
    }
  }

  private filePathFor(id: string): string {
    const safeId = id.replace(/[^a-zA-Z0-9_-]/g, '');
    if (!safeId) throw new Error('Invalid conversation ID');
    return path.join(this.dir, `${safeId}.json`);
  }
}

export function refreshConversationMeta(conversation: ChatConversation): ChatConversation {
  const msgs = conversation.messages;
  const firstUser = msgs.find((m) => m.role === 'user');
  const lastAssistant = [...msgs].reverse().find((m) => m.role === 'assistant');
  const lastMsg = msgs[msgs.length - 1];

  const autoTitle =
    conversation.meta.title === 'New Chat' && firstUser
      ? firstUser.content.trim().split(/\r?\n/)[0]!.slice(0, 60)
      : conversation.meta.title;

  const previewSource = lastMsg?.content?.trim() ?? '';

  return {
    ...conversation,
    meta: {
      ...conversation.meta,
      title: autoTitle || 'New Chat',
      updatedAt: lastMsg?.createdAt ?? conversation.meta.updatedAt,
      messageCount: msgs.length,
      lastProvider: lastAssistant?.provider ?? conversation.meta.lastProvider,
      lastModel: lastAssistant?.model ?? conversation.meta.lastModel,
      preview: previewSource.slice(0, 120),
    },
  };
}

/**
 * Formats prior conversation messages into a compact context block when continuing a saved chat
 * on a different provider (or when a provider CLI session needs re-hydrating).
 */
export function buildPriorHistoryContext(
  messages: readonly ChatMessage[],
  maxChars = 12_000,
): string | undefined {
  if (messages.length === 0) return undefined;
  const lines: string[] = [];
  let total = 0;

  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i]!;
    if (!msg.content.trim()) continue;
    const roleLabel = msg.role === 'user' ? 'User' : `Assistant (${msg.provider ?? 'orchestrator'}/${msg.model ?? ''})`;
    const snippet = msg.content.trim().slice(0, 2000);
    const block = `[${roleLabel}]:\n${snippet}`;
    if (total + block.length > maxChars && lines.length > 0) break;
    lines.unshift(block);
    total += block.length + 2;
  }

  if (lines.length === 0) return undefined;
  return [
    '<prior_conversation_history>',
    'The user is continuing an earlier conversation. Use this prior chat history as context:',
    ...lines,
    '</prior_conversation_history>',
  ].join('\n\n');
}
