import { ApiClient } from '../client';

/**
 * Observed Cloudflare Workers, D1, R2, and Durable Objects usage metrics.
 */
export interface CloudflareQuotas {
  workers: {
    requests: number;
    cpuTime: number;
  };
  d1: {
    reads: number;
    writes: number;
    storage: number;
  };
  r2: {
    storage: number;
    classA: number;
    classB: number;
  };
  do: {
    requests: number;
    duration: number;
    sqlReads: number;
  };
}

/**
 * Retrieve Cloudflare infrastructure quota usage reported by the Core API.
 */
export class CloudflareModule {
  constructor(private client: ApiClient) {}

  /**
   * Fetches current Cloudflare resource quota metrics for the active instance.
   */
  async getQuotas(): Promise<{ data: CloudflareQuotas }> {
    return this.client.get('/cloudflare/quotas');
  }
}
