import { ApiClient } from '../client';

export type ThemeStatus = 'active' | 'inactive';
export type ThemeSlot = 'default' | 'domain';

export interface ThemeInventoryRecord {
  slug: string;
  name: string;
  framework: string;
  version: string;
  mappedDomain: string | null;
  slot: ThemeSlot;
  deploymentRef: string | null;
  deploymentVerification: 'NOT_VERIFIED';
  status: ThemeStatus;
  createdAt: string;
  updatedAt: string;
}

export type ThemeDescriptorVerificationSummary =
  | {
      verified: true;
      status: 'VERIFIED';
      releaseId: string;
      kid: string;
      publisher: string;
      bundleSha256: string;
    }
  | {
      verified: false;
      status: 'NOT_PROVIDED';
    };

export interface ThemeListParams {
  page?: number;
  limit?: number;
  status?: ThemeStatus;
  slot?: 'default';
  domain?: string;
}

export interface ThemeListResponse {
  success: boolean;
  data: ThemeInventoryRecord[];
  pagination: {
    page: number;
    limit: number;
    total: number;
  };
  deploymentVerification: 'NOT_VERIFIED';
  liveRoutingManaged: false;
}

export interface ThemeDetailResponse {
  success: boolean;
  data: ThemeInventoryRecord;
  deploymentVerification: 'NOT_VERIFIED';
  liveRoutingManaged: false;
}

export interface ThemeRegisterPayload {
  slug: string;
  name: string;
  framework: string;
  version: string;
  mappedDomain?: string | null;
  deploymentRef?: string | null;
  releaseDescriptorJwt?: string;
}

export interface ThemeRegisterResponse {
  success: boolean;
  data: ThemeInventoryRecord;
  descriptorVerification: ThemeDescriptorVerificationSummary;
  deploymentVerification: 'NOT_VERIFIED';
  liveRoutingChanged: false;
}

export interface ThemeActivatePayload {
  expectedVersion?: string;
  expectedUpdatedAt?: string;
  releaseDescriptorJwt?: string;
}

export interface ThemeActivateResponse {
  success: boolean;
  changed: boolean;
  previousActiveSlug: string | null;
  data: ThemeInventoryRecord;
  descriptorVerification: ThemeDescriptorVerificationSummary;
  deploymentVerification: 'NOT_VERIFIED';
  liveRoutingChanged: false;
}

export interface ThemeDeactivatePayload {
  expectedVersion?: string;
  expectedUpdatedAt?: string;
}

export interface ThemeDeactivateResponse {
  success: boolean;
  changed: boolean;
  dataRetained: true;
  data: ThemeInventoryRecord;
  deploymentVerification: 'NOT_VERIFIED';
  liveRoutingChanged: false;
}

const CANONICAL_THEME_SLUG_RE = /^[a-z][a-z0-9-]{1,31}$/;
const THEME_SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function assertCanonicalThemeSlug(slug: string): string {
  if (typeof slug !== 'string' || !CANONICAL_THEME_SLUG_RE.test(slug)) {
    throw new Error('Invalid theme slug (must be canonical lowercase 2-32 chars: ^[a-z][a-z0-9-]{1,31}$)');
  }
  return slug;
}

/**
 * SDK client for Minimal Theme Manager Inventory & Controlled Activation (`/v1/admin/themes`).
 *
 * Strictly maps the 5 As-Built Core API endpoints:
 * - GET  /themes                  (`apps:view`)
 * - GET  /themes/:slug            (`apps:view`)
 * - POST /themes                  (`apps:manage`, registers strictly `inactive`)
 * - POST /themes/:slug/activate   (`apps:manage`, atomic CAS activation, `liveRoutingChanged: false`)
 * - POST /themes/:slug/deactivate (`apps:manage`, non-destructive CAS deactivation, `dataRetained: true`)
 */
export class ThemesModule {
  constructor(private client: ApiClient) {}

  async list(params?: ThemeListParams): Promise<ThemeListResponse> {
    if (params?.slot && params?.domain) {
      throw new Error('Specify either slot="default" or domain, not both');
    }
    const query = new URLSearchParams();
    if (params?.page !== undefined) query.append('page', String(params.page));
    if (params?.limit !== undefined) query.append('limit', String(params.limit));
    if (params?.status) query.append('status', params.status);
    if (params?.slot) query.append('slot', params.slot);
    if (params?.domain) query.append('domain', params.domain);
    const qs = query.toString();
    return this.client.get(qs ? `/themes?${qs}` : '/themes');
  }

  async get(slug: string): Promise<ThemeDetailResponse> {
    const cleanSlug = assertCanonicalThemeSlug(slug);
    return this.client.get(`/themes/${encodeURIComponent(cleanSlug)}`);
  }

  async register(payload: ThemeRegisterPayload): Promise<ThemeRegisterResponse> {
    assertCanonicalThemeSlug(payload.slug);
    if (typeof payload.name !== 'string' || !payload.name.trim()) {
      throw new Error('Theme name is required');
    }
    if (typeof payload.framework !== 'string' || !payload.framework.trim()) {
      throw new Error('Theme framework is required');
    }
    if (typeof payload.version !== 'string' || !THEME_SEMVER_RE.test(payload.version)) {
      throw new Error('Theme version must be valid SemVer 2.0.0');
    }
    return this.client.post('/themes', payload);
  }

  async activate(slug: string, payload: ThemeActivatePayload = {}): Promise<ThemeActivateResponse> {
    const cleanSlug = assertCanonicalThemeSlug(slug);
    return this.client.post(`/themes/${encodeURIComponent(cleanSlug)}/activate`, payload);
  }

  async deactivate(slug: string, payload: ThemeDeactivatePayload = {}): Promise<ThemeDeactivateResponse> {
    const cleanSlug = assertCanonicalThemeSlug(slug);
    return this.client.post(`/themes/${encodeURIComponent(cleanSlug)}/deactivate`, payload);
  }
}
