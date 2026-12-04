/**
 * Chatbot Profile Service
 * 
 * Handles CRUD operations for AI Bot Profiles.
 * Follows the Route -> Service -> Database pattern (Coding Guidelines §2).
 */

import { eq } from 'drizzle-orm';
import { wbChatbotProfiles } from '@webbios/db/src/schema';
import { ulid } from 'ulid';

type DrizzleD1 = ReturnType<typeof import('../../db').getDb>;

export interface CreateBotProfileInput {
  name: string;
  description?: string;
  type?: 'public' | 'internal';
  chatModelConfigId?: string;
  systemPrompt?: string;
  welcomeMessage?: string;
  tone?: string;
  themeColor?: string;
  avatarUrl?: string;
  position?: string;
  visibility?: string;
  allowedRoles?: string[];
  createdBy?: string;
}

export interface UpdateBotProfileInput {
  name?: string;
  description?: string;
  type?: 'public' | 'internal';
  chatModelConfigId?: string | null;
  systemPrompt?: string;
  welcomeMessage?: string;
  tone?: string;
  themeColor?: string;
  avatarUrl?: string;
  position?: string;
  visibility?: string;
  allowedRoles?: string[];
  isActive?: boolean;
}

export class BotProfileService {
  constructor(private readonly db: DrizzleD1) {}

  async listProfiles() {
    return this.db.select().from(wbChatbotProfiles).all();
  }

  async getProfileById(id: string) {
    const results = await this.db
      .select()
      .from(wbChatbotProfiles)
      .where(eq(wbChatbotProfiles.id, id))
      .limit(1);
    return results[0] ?? null;
  }

  async createProfile(input: CreateBotProfileInput) {
    const id = ulid();
    const now = new Date().toISOString();

    await this.db.insert(wbChatbotProfiles).values({
      id,
      name: input.name,
      description: input.description,
      type: input.type ?? 'public',
      chatModelConfigId: input.chatModelConfigId,
      systemPrompt: input.systemPrompt,
      welcomeMessage: input.welcomeMessage,
      tone: input.tone ?? 'professional',
      themeColor: input.themeColor ?? '#6366f1',
      avatarUrl: input.avatarUrl,
      position: input.position ?? 'bottom-right',
      visibility: input.visibility ?? 'public',
      allowedRoles: input.allowedRoles ? JSON.stringify(input.allowedRoles) : '[]',
      isActive: true,
      createdBy: input.createdBy,
      createdAt: now,
      updatedAt: now,
    });

    return this.getProfileById(id);
  }

  async updateProfile(id: string, input: UpdateBotProfileInput) {
    const updateData: Record<string, unknown> = {
      updatedAt: new Date().toISOString(),
    };

    if (input.name !== undefined) updateData.name = input.name;
    if (input.description !== undefined) updateData.description = input.description;
    if (input.type !== undefined) updateData.type = input.type;
    if (input.chatModelConfigId !== undefined) updateData.chatModelConfigId = input.chatModelConfigId;
    if (input.systemPrompt !== undefined) updateData.systemPrompt = input.systemPrompt;
    if (input.welcomeMessage !== undefined) updateData.welcomeMessage = input.welcomeMessage;
    if (input.tone !== undefined) updateData.tone = input.tone;
    if (input.themeColor !== undefined) updateData.themeColor = input.themeColor;
    if (input.avatarUrl !== undefined) updateData.avatarUrl = input.avatarUrl;
    if (input.position !== undefined) updateData.position = input.position;
    if (input.visibility !== undefined) updateData.visibility = input.visibility;
    if (input.allowedRoles !== undefined) updateData.allowedRoles = JSON.stringify(input.allowedRoles);
    if (input.isActive !== undefined) updateData.isActive = input.isActive;

    await this.db
      .update(wbChatbotProfiles)
      .set(updateData)
      .where(eq(wbChatbotProfiles.id, id));

    return this.getProfileById(id);
  }

  async deleteProfile(id: string) {
    await this.db.delete(wbChatbotProfiles).where(eq(wbChatbotProfiles.id, id));
  }
}
