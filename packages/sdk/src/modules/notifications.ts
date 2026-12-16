import { ApiClient } from '../client';

/**
 * Notification entry returned by WebbiOS Core or the Platform Control Plane.
 */
export interface Notification {
  id: string;
  type: string;
  title: string;
  content: string;
  link?: string;
  isRead: boolean;
  createdAt: string;
}

/**
 * Read and acknowledge internal Core notifications and system-wide announcements.
 */
export class NotificationsModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists internal notifications for the authenticated user.
   */
  async getInternal(): Promise<{ data: Notification[] }> {
    return this.client.get('/notifications');
  }

  /**
   * Lists system-wide announcements from the Platform Control Plane gateway.
   */
  async getSystem(): Promise<{ data: Notification[] }> {
    const res = await fetch('https://platform.webbios.dev/api/v1/platform/notifications');
    if (!res.ok) {
      return { data: [] };
    }
    const json = await res.json();
    return json;
  }

  /**
   * Marks a single internal notification as read.
   */
  async markAsRead(id: string): Promise<void> {
    return this.client.put(`/notifications/${id}/read`, {});
  }
}
