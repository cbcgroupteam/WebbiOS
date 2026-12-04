/**
 * Chatbot Knowledge Service
 * 
 * Handles CRUD operations for AI Bot Data Sources (Knowledge Base).
 * Follows the Route -> Service -> Database pattern.
 */

import { eq } from 'drizzle-orm';
import { wbChatbotKnowledge } from '@webbios/db/src/schema';
import { ulid } from 'ulid';

type DrizzleD1 = ReturnType<typeof import('../../db').getDb>;

export interface CreateKnowledgeInput {
  botId: string;
  sourceType: 'wiki' | 'crm' | 'upload' | 'url';
  sourceId?: string;
  name: string;
}

export class KnowledgeService {
  constructor(private readonly db: DrizzleD1) {}

  async listKnowledgeForBot(botId: string) {
    return this.db
      .select()
      .from(wbChatbotKnowledge)
      .where(eq(wbChatbotKnowledge.botId, botId))
      .all();
  }

  async getKnowledgeById(id: string) {
    const results = await this.db
      .select()
      .from(wbChatbotKnowledge)
      .where(eq(wbChatbotKnowledge.id, id))
      .limit(1);
    return results[0] ?? null;
  }

  async addKnowledge(input: CreateKnowledgeInput) {
    const id = ulid();
    const now = new Date().toISOString();

    await this.db.insert(wbChatbotKnowledge).values({
      id,
      botId: input.botId,
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      name: input.name,
      syncStatus: 'pending',
      createdAt: now,
    });

    return this.getKnowledgeById(id);
  }

  async updateSyncStatus(id: string, status: 'pending' | 'synced' | 'error') {
    await this.db
      .update(wbChatbotKnowledge)
      .set({
        syncStatus: status,
        lastSyncAt: status === 'synced' ? new Date().toISOString() : undefined,
      })
      .where(eq(wbChatbotKnowledge.id, id));

    return this.getKnowledgeById(id);
  }

  async removeKnowledge(id: string) {
    await this.db.delete(wbChatbotKnowledge).where(eq(wbChatbotKnowledge.id, id));
  }
}
