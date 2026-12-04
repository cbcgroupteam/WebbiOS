/**
 * WebbiOS Chatbot Module for the SDK.
 *
 * Provides a typed client interface for interacting with the Chatbot API.
 * Used by Chatbot Admin UI, Public Widget, and internal WebbiOS apps.
 */

import { ApiClient } from '../client';
import { ChatResponse, ChatMessage } from './ai';

// ============================================================
// Type Definitions
// ============================================================

export interface BotProfile {
  id: string;
  name: string;
  description: string | null;
  type: 'public' | 'internal';
  chatModelConfigId: string | null;
  systemPrompt: string | null;
  welcomeMessage: string | null;
  tone: string | null;
  themeColor: string | null;
  avatarUrl: string | null;
  position: string;
  visibility: string;
  allowedRoles: string[];
  isActive: boolean;
  createdBy: string | null;
  createdAt: string;
  updatedAt: string;
}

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
}

export interface UpdateBotProfileInput extends Partial<CreateBotProfileInput> {
  isActive?: boolean;
}

export interface BotKnowledgeSource {
  id: string;
  botId: string;
  sourceType: 'wiki' | 'crm' | 'upload' | 'url';
  sourceId: string | null;
  name: string;
  syncStatus: 'pending' | 'synced' | 'error';
  lastSyncAt: string | null;
  createdAt: string;
}

export interface CreateKnowledgeInput {
  botId: string;
  sourceType: 'wiki' | 'crm' | 'upload' | 'url';
  sourceId?: string;
  name: string;
}

export interface ChatSession {
  id: string;
  botId: string;
  userId: string | null;
  visitorId: string | null;
  title: string;
  status: 'active' | 'archived' | 'handoff';
  createdAt: string;
  updatedAt: string;
}

export interface ChatMessageRecord {
  id: string;
  sessionId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  tokensUsed: number;
  latencyMs: number;
  feedback: string | null;
  createdAt: string;
}

// ============================================================
// Chatbot Module Class
// ============================================================

export class ChatbotModule {
  constructor(private client: ApiClient) {}

  // ---- Profiles ----

  async getProfiles(): Promise<BotProfile[]> {
    const data = await this.client.get('/chatbot/profiles');
    return data.data;
  }

  async createProfile(input: CreateBotProfileInput): Promise<BotProfile> {
    const data = await this.client.post('/chatbot/profiles', input);
    return data.data;
  }

  async updateProfile(id: string, input: UpdateBotProfileInput): Promise<BotProfile> {
    const data = await this.client.put(`/chatbot/profiles/${id}`, input);
    return data.data;
  }

  async deleteProfile(id: string): Promise<void> {
    await this.client.delete(`/chatbot/profiles/${id}`);
  }

  // ---- Templates ----

  /**
   * Retrieves a list of pre-configured chatbot templates.
   * Templates include default settings like system prompts, theme colors, and welcome messages.
   * Translations for the default templates are also included.
   * 
   * @returns {Promise<any[]>} A list of chatbot templates.
   */
  async getTemplates(): Promise<any[]> {
    const data = await this.client.get('/chatbot/templates');
    return data.data;
  }

  // ---- Knowledge Base ----

  async getKnowledgeSources(botId: string): Promise<BotKnowledgeSource[]> {
    const data = await this.client.get(`/chatbot/knowledge/${botId}`);
    return data.data;
  }

  async addKnowledgeSource(input: CreateKnowledgeInput): Promise<BotKnowledgeSource> {
    const data = await this.client.post('/chatbot/knowledge', input);
    return data.data;
  }

  async updateKnowledgeSyncStatus(id: string, syncStatus: 'pending' | 'synced' | 'error'): Promise<BotKnowledgeSource> {
    const data = await this.client.put(`/chatbot/knowledge/${id}/sync`, { syncStatus });
    return data.data;
  }

  async removeKnowledgeSource(id: string): Promise<void> {
    await this.client.delete(`/chatbot/knowledge/${id}`);
  }

  // ---- Chat Interaction ----

  async initSession(botId: string, visitorId?: string): Promise<{ sessionId: string }> {
    const data = await this.client.post('/chatbot/chat/session', { botId, visitorId });
    return data.data;
  }

  async getSessionHistory(sessionId: string): Promise<ChatMessage[]> {
    const data = await this.client.get(`/chatbot/chat/session/${sessionId}/history`);
    return data.data;
  }

  async sendMessage(sessionId: string, message: string): Promise<{ message: string; tokensUsed: any; latencyMs: number }> {
    const data = await this.client.post('/chatbot/chat/message', { sessionId, message });
    return data.data;
  }
}
