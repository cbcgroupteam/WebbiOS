import { ApiClient } from '../client';

export class BackupModule {
  constructor(private client: ApiClient) {}

  /**
   * Export a backup snapshot of the system configurations.
   */
  async exportSnapshot(): Promise<any> {
    const data = await this.client.get('/backup/export');
    return data;
  }

  /**
   * Import a backup snapshot to restore system configurations.
   * @param snapshot The JSON snapshot object
   */
  async importSnapshot(snapshot: any): Promise<any> {
    const data = await this.client.post('/backup/import', snapshot);
    return data;
  }
}
