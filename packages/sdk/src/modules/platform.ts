import { ApiClient } from '../client';

/**
 * Registered instance/shop entry returned by the Platform Control Plane.
 */
export interface Shop {
  id: string;
  name: string;
  domain: string;
  status: string;
}

/**
 * License record returned by the Platform Control Plane.
 */
export interface License {
  id: string;
  key: string;
  type: string;
  status: string;
}

/**
 * Legacy Core update metadata payload.
 * @deprecated Prefer signed lifecycle updates via `AdminUpdatesClient` and the Core Update Planner/Executor flow.
 */
export interface WebbiOSUpdate {
  latest_version: string;
  release_notes: string;
  download_url: string;
  is_critical: boolean;
}

/**
 * Client for querying Platform Control Plane metadata endpoints.
 */
export class PlatformModule {
  constructor(private client: ApiClient) {}

  /**
   * Lists registered shops/instances.
   */
  async getShops(): Promise<{ data: Shop[] }> {
    return this.client.get('/v1/shops');
  }

  /**
   * Lists licenses associated with the platform account.
   */
  async getLicenses(): Promise<{ data: License[] }> {
    return this.client.get('/v1/licenses');
  }

  /**
   * Checks for available Core updates relative to `currentVersion`.
   * @deprecated Prefer the signed lifecycle update flow in `AdminUpdatesClient`.
   */
  async checkUpdate(currentVersion: string): Promise<WebbiOSUpdate> {
    return this.client.get(`/v1/updates/core?current_version=${currentVersion}`);
  }
}
