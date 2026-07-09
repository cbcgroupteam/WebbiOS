import { ApiClient } from '../client';

export interface CronJob {
  id: string;
  name: string;
  taskType: string;
  payload: any;
  cronExpression?: string;
  nextRunAt: string;
  status: string;
  lastRunAt?: string;
  lastError?: string;
  createdAt: string;
  updatedAt: string;
}

export class CronJobsModule {
  constructor(private client: ApiClient) {}

  async list(params?: { search?: string }): Promise<{ data: CronJob[]; meta: any }> {
    let query = '';
    if (params?.search) {
      query = `?search=${encodeURIComponent(params.search)}`;
    }
    return this.client.get(`/cron-jobs${query}`);
  }

  async create(data: Partial<CronJob>): Promise<{ success: boolean; data: CronJob; error?: string }> {
    return this.client.post('/cron-jobs', data);
  }

  async updateStatus(id: string, status: string): Promise<{ success: boolean; data: CronJob; error?: string }> {
    return this.client.put(`/cron-jobs/${id}/status`, { status });
  }

  async delete(id: string): Promise<{ success: boolean; error?: string }> {
    return this.client.delete(`/cron-jobs/${id}`);
  }
}
