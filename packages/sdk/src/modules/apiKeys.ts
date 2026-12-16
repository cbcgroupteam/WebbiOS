import { ApiClient } from '../client';

/**
 * Administrative API key metadata returned by WebbiOS Core.
 * Raw key secrets are never returned after initial creation.
 */
export interface ApiKey {
  id: string;
  name: string;
  secretPrefix: string;
  scopes: string[];
  status: string;
  createdBy: string;
  expiresAt: string | null;
  lastUsedAt: string | null;
  requestCount: number;
  createdAt: string;
}

/**
 * Manage scoped API keys for server-to-server integration with WebbiOS Core.
 */
export class ApiKeysModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists API keys with optional pagination.
   */
  async list(params?: { page?: number; limit?: number }): Promise<{ data: ApiKey[]; meta: any }> {
    const query = new URLSearchParams();
    if (params?.page) query.append('page', params.page.toString());
    if (params?.limit) query.append('limit', params.limit.toString());

    return this.client.get(`/api-keys?${query.toString()}`);
  }

  /**
   * Creates a new API key. The returned `rawSecret` is shown once and must be stored securely by the caller.
   */
  async create(data: {
    name: string;
    scopes?: string[];
  }): Promise<{ success: boolean; data?: ApiKey & { rawSecret: string }; error?: string }> {
    return this.client.post('/api-keys', data);
  }

  /**
   * Permanently revokes and deletes an API key by ID.
   */
  async delete(id: string): Promise<{ success: boolean; error?: string }> {
    return this.client.delete(`/api-keys/${id}`);
  }
}
