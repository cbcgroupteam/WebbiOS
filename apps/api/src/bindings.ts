export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  STORAGE?: R2Bucket;
  PUBLIC_STORAGE?: R2Bucket;
  CORE_PUBLIC_CDN_URL?: string;
  CACHE_KV?: KVNamespace;
  CLOUDFLARE_API_TOKEN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  WORKER_NAME?: string;
  SHOP_ID?: string;
  // Workers AI binding (free tier, zero-latency)
  AI?: Ai;
  // Legacy optional Service Bindings — kept optional for backward type compatibility only
  CRM_API?: Fetcher;
  PM_API?: Fetcher;
  CHATBOT_API?: Fetcher;
  VECTOR_INDEX?: VectorizeIndex;
  // Cloudflare Queues - Event Bus
  EVENTS_QUEUE?: Queue;
  INSTANCE_TYPE?: string;
  ALLOWED_ORIGINS?: string;
  PUBLIC_ALLOWED_ORIGINS?: string;
  ALLOWED_LOCAL_DEV_ORIGINS?: string;
  // Instance Runtime Identity & Domain Mode (provider-neutral, non-secret)
  CORE_ADMIN_ORIGIN?: string;
  CORE_API_ORIGIN?: string;
  CORE_DOMAIN_MODE?: string; // 'free_domain' | 'custom_domain'
  CORE_DOMAIN_READINESS?: string; // 'verified' | 'pending' | 'failed'
  CORE_TRANSPORT_PROFILE?: string; // 'custom_domain' | 'basic_t2'
  // Observed Build / Release Metadata (distinct API vs Dashboard release identity)
  CORE_RELEASE_VERSION?: string;
  CORE_API_VERSION?: string;
  CORE_API_RELEASE_DIGEST?: string;
  CORE_DASHBOARD_VERSION?: string;
  CORE_DASHBOARD_RELEASE_DIGEST?: string;
  CORE_SDK_COMPAT_VERSION?: string;
  CORE_OVERLAY_CONFIG_VERSION?: string;
  CORE_OVERLAY_DIGEST?: string;
  // Authenticated Control Plane Distribution & Release Verification (read-only discovery)
  PLATFORM_CONTROL_PLANE_URL?: string;
  PLATFORM_RELEASE_READ_TOKEN?: string;
  RELEASE_PUBLISHER_JWKS_JSON?: string;
  ADAPTER_SIGNING_JWKS_JSON?: string;
  // Provider-neutral Executor Boundary (disabled fail-closed by default; zero CF creds in Core)
  EXECUTOR_DISPATCH_ENABLED?: string;
  EXECUTOR_DISPATCH_URL?: string;
  EXECUTOR_DISPATCH_TOKEN?: string;
  EXECUTOR_CLAIM_TOKEN_HASH?: string;
  EXECUTOR_CLAIM_TOKEN_HASHES?: string;
  EXECUTOR_AUTH_JWKS_JSON?: string;
  EXECUTOR_LEASE_TTL_SECONDS?: string;
  EXECUTOR_ISSUER?: string;
  APP_PROVISIONING_POLICY_JSON?: string;
  MANIFEST_SIGNER_AUTH_JWKS_JSON?: string;
  MANIFEST_SIGNER_ISSUER?: string;
  MANIFEST_SIGNER_PRINCIPAL?: string;
  // Foundation Gateway & Transport (WP-P2-02A)
  CORE_INSTANCE_ID?: string;
  CORE_ISSUER?: string;
  CORE_SIGNING_PRIVATE_KEY_JWK?: string;
  CORE_SIGNING_KEY_ID?: string;
  GATEWAY_ALLOWED_ZONE_SUFFIX?: string;
  GATEWAY_REQUEST_TIMEOUT_MS?: string;
  PRIVATE_STORAGE?: R2Bucket;
  // Single-use fresh-install Owner bootstrap credential hash (fail-closed disabled when unset or once any user exists)
  OWNER_BOOTSTRAP_TOKEN_HASH?: string;
  OWNER_BOOTSTRAP_EXPIRES_AT?: string;
  // Optional Cloudflare OAuth metadata (tokens are vaulted strictly inside the Executor, never in Core)
  CLOUDFLARE_OAUTH_CLIENT_ID?: string;
  CLOUDFLARE_OAUTH_REDIRECT_URI?: string;
}

declare module 'hono' {
  interface ContextVariableMap {
    user: {
      sub: string;
      sid?: string;
      role?: string | null;
      authType?: 'jwt' | 'api_key';
      scopes?: string[];
      [key: string]: any;
    };
  }
}
