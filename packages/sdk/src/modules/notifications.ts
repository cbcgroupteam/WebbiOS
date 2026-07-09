import { ApiClient } from '../client';

export interface Notification {
  id: string;
  type: string;
  title: string;
  content: string;
  link?: string;
  isRead: boolean;
  createdAt: string;
}

export class NotificationsModule {
  constructor(private client: ApiClient) {}

  /**
   * Lấy danh sách thông báo nội bộ
   */
  async getInternal(): Promise<{ data: Notification[] }> {
    return this.client.get('/notifications');
  }

  /**
   * Lấy danh sách thông báo hệ thống từ Platform Gateway
   */
  async getSystem(): Promise<{ data: Notification[] }> {
    // In production, this should ideally be fetched directly if CORS is allowed,
    // or proxy through the internal API if we want to avoid exposing the client directly.
    // For now, we fetch directly from platform API gateway as per plan.
    const res = await fetch('https://platform.webbios.dev/api/v1/platform/notifications');
    if (!res.ok) {
      return { data: [] };
    }
    const json = await res.json();
    return json;
  }

  /**
   * Đánh dấu 1 thông báo là đã đọc
   */
  async markAsRead(id: string): Promise<void> {
    return this.client.put(`/notifications/${id}/read`, {});
  }
}
