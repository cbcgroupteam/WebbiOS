import { ApiClient } from '../../client';

export type AdminUpdateTargetType = 'core' | 'app' | 'theme';

export interface InstallUpdatePayload {
  shopId: string;
  version: string;
  targetId: string;
  type: AdminUpdateTargetType | string;
  previousVersion?: string;
}

export interface InstallUpdateResponse {
  success: boolean;
  deferred?: boolean;
  error_code?: string;
  error?: string;
  message?: string;
  jobId?: string;
}

const ALLOWED_UPDATE_TYPES = new Set<string>(['core', 'app', 'theme']);
const SAFE_IDENTIFIER_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;
const SAFE_VERSION_RE =
  /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\.(0|[1-9]\d*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export class AdminUpdatesClient {
  private client: ApiClient;

  constructor(client: ApiClient) {
    this.client = client;
  }

  /**
   * Request to install an update for Core, App, or Theme.
   *
   * Note (WP-P2-03): Core API currently fails closed with HTTP 503
   * (`CORE_UPDATE_DISPATCH_DEFERRED`) until signed release descriptors and
   * operator-approved rollout execution are authorized. This client validates
   * request fields fail-closed and propagates server errors honestly without
   * simulating success or returning a synthetic `jobId`.
   */
  async installUpdate(payload: InstallUpdatePayload): Promise<InstallUpdateResponse> {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new Error('Invalid update payload');
    }

    const shopId = typeof payload.shopId === 'string' ? payload.shopId.trim() : '';
    const targetId = typeof payload.targetId === 'string' ? payload.targetId.trim() : '';
    const version = typeof payload.version === 'string' ? payload.version.trim() : '';
    const type = typeof payload.type === 'string' ? payload.type.trim().toLowerCase() : '';

    if (!SAFE_IDENTIFIER_RE.test(shopId)) {
      throw new Error('Invalid update payload: missing or malformed shopId');
    }
    if (!SAFE_IDENTIFIER_RE.test(targetId)) {
      throw new Error('Invalid update payload: missing or malformed targetId');
    }
    if (!version || version.length > 64 || !SAFE_VERSION_RE.test(version)) {
      throw new Error('Invalid update payload: missing or malformed version');
    }
    if (!ALLOWED_UPDATE_TYPES.has(type)) {
      throw new Error('Invalid update payload: type must be one of core, app, theme');
    }

    const body: {
      shopId: string;
      version: string;
      targetId: string;
      type: AdminUpdateTargetType;
      previousVersion?: string;
    } = {
      shopId,
      version,
      targetId,
      type: type as AdminUpdateTargetType,
    };

    if (payload.previousVersion !== undefined && payload.previousVersion !== '') {
      const prev = typeof payload.previousVersion === 'string' ? payload.previousVersion.trim() : '';
      if (!prev || prev.length > 64 || !SAFE_VERSION_RE.test(prev)) {
        throw new Error('Invalid update payload: malformed previousVersion');
      }
      body.previousVersion = prev;
    }

    return this.client.post('/updates/install', body);
  }
}
