import { ApiClient } from '../client';

/**
 * Core user account record.
 */
export interface User {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  roleId: string;
  roleName?: string;
  status: string;
  lastLoginAt: string;
  createdAt: string;
}

/**
 * Manage Core user accounts, statuses, permissions, and password resets.
 */
export class UsersModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists users with optional pagination and free-text search.
   */
  async list(params?: {
    page?: number;
    limit?: number;
    search?: string;
  }): Promise<{ data: User[]; meta: any }> {
    const query = new URLSearchParams();
    if (params?.page) query.append('page', params.page.toString());
    if (params?.limit) query.append('limit', params.limit.toString());
    if (params?.search) query.append('search', params.search);

    return this.client.get(`/users?${query.toString()}`);
  }

  /**
   * Retrieves a single user record by ID.
   */
  async get(id: string): Promise<{ data: User }> {
    return this.client.get(`/users/${id}`);
  }

  /**
   * Retrieves the effective RBAC permission keys granted to a user.
   */
  async getPermissions(id: string): Promise<{ data: string[] }> {
    return this.client.get(`/users/${id}/permissions`);
  }

  /**
   * Creates a new Core user account.
   */
  async create(data: any): Promise<{ success: boolean; data?: User; error?: string }> {
    return this.client.post('/users', data);
  }

  /**
   * Updates an existing user's profile or role assignment.
   */
  async update(id: string, data: any): Promise<{ success: boolean; error?: string }> {
    return this.client.put(`/users/${id}`, data);
  }

  /**
   * Updates a user's account status (for example, `active` or `suspended`).
   */
  async updateStatus(id: string, status: string): Promise<{ success: boolean; error?: string }> {
    return this.client.put(`/users/${id}/status`, { status });
  }

  /**
   * Resets a user's password or triggers a password reset email.
   */
  async resetPassword(
    id: string,
    data: { password?: string; sendEmail?: boolean },
  ): Promise<{ success: boolean; error?: string }> {
    return this.client.post(`/users/${id}/reset-password`, data);
  }
}
