import { ApiClient } from '../client';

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

export class CloudflareModule {
  constructor(private client: ApiClient) { }

  async getQuotas(): Promise<{ data: CloudflareQuotas }> {
    return this.client.get('/cloudflare/quotas');
  }
}
