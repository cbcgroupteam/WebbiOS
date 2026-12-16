import { ApiClient } from '../client';

/**
 * Scheduled background job definition managed by WebbiOS Core.
 */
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

/**
 * Manage scheduled Core background jobs.
 */
export class CronJobsModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists configured cron jobs, optionally filtered by a search query.
   */
  async list(params?: { search?: string }): Promise<{ data: CronJob[]; meta: any }> {
    let query = '';
    if (params?.search) {
      query = `?search=${encodeURIComponent(params.search)}`;
    }
    return this.client.get(`/cron-jobs${query}`);
  }

  /**
   * Creates a new scheduled cron job.
   */
  async create(
    data: Partial<CronJob>,
  ): Promise<{ success: boolean; data: CronJob; error?: string }> {
    return this.client.post('/cron-jobs', data);
  }

  /**
   * Updates the execution status (for example, `active` or `paused`) of a cron job.
   */
  async updateStatus(
    id: string,
    status: string,
  ): Promise<{ success: boolean; data: CronJob; error?: string }> {
    return this.client.put(`/cron-jobs/${id}/status`, { status });
  }

  /**
   * Deletes a scheduled cron job by ID.
   */
  async delete(id: string): Promise<{ success: boolean; error?: string }> {
    return this.client.delete(`/cron-jobs/${id}`);
  }
}
