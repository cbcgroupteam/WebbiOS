import { ApiClient } from '../client';

/**
 * Immutable audit log entry recorded for administrative and lifecycle mutations.
 */
export interface AuditLog {
  id: string;
  action: string;
  resourceType: string;
  resourceId?: string;
  resourceTitle?: string;
  changes?: any;
  route?: string;
  method?: string;
  ipAddress?: string;
  userAgent?: string;
  createdAt: string;
  userEmail?: string;
}

/**
 * Read-only query interface for Core audit logs.
 */
export class AuditLogsModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists audit log entries filtered by time window or free-text search.
   */
  async list(params?: {
    page?: number;
    limit?: number;
    timeFilter?: string;
    startDate?: string;
    endDate?: string;
    search?: string;
  }): Promise<{ data: AuditLog[]; meta: any }> {
    const query = new URLSearchParams();
    if (params?.page) query.append('page', params.page.toString());
    if (params?.limit) query.append('limit', params.limit.toString());
    if (params?.timeFilter) query.append('timeFilter', params.timeFilter);
    if (params?.startDate) query.append('startDate', params.startDate);
    if (params?.endDate) query.append('endDate', params.endDate);
    if (params?.search) query.append('search', params.search);

    return this.client.get(`/audit-logs?${query.toString()}`);
  }
}
