import { ApiClient } from '../client';

/**
 * Manage outbound webhook subscriptions registered in WebbiOS Core.
 */
export class WebhooksModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists all configured outbound webhooks.
   */
  async getWebhooks(): Promise<any[]> {
    const data = await this.client.get('/webhooks');
    return data.data;
  }

  /**
   * Creates a new outbound webhook subscription.
   */
  async createWebhook(payload: {
    name: string;
    url: string;
    events: string[];
    secret?: string;
    status?: string;
  }): Promise<any> {
    const data = await this.client.post('/webhooks', payload);
    return data;
  }

  /**
   * Updates an existing outbound webhook subscription by ID.
   */
  async updateWebhook(
    id: string,
    payload: { name: string; url: string; events: string[]; secret?: string; status?: string },
  ): Promise<any> {
    const data = await this.client.put(`/webhooks/${id}`, payload);
    return data;
  }

  /**
   * Deletes an outbound webhook subscription by ID.
   */
  async deleteWebhook(id: string): Promise<any> {
    const data = await this.client.delete(`/webhooks/${id}`);
    return data;
  }
}
