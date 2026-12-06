export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  STORAGE: R2Bucket;
  CACHE_KV: KVNamespace;
  CLOUDFLARE_API_TOKEN: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  WORKER_NAME: string;
  SHOP_ID?: string;
  // Workers AI binding (free tier, zero-latency)
  AI?: Ai;
  // Service Bindings — App Workers
  CRM_API: Fetcher;
  PM_API?: Fetcher;
  CHATBOT_API?: Fetcher;
  VECTOR_INDEX: VectorizeIndex;
  // Cloudflare Queues - Event Bus
  EVENTS_QUEUE?: Queue;
  INSTANCE_TYPE?: string;
  ALLOWED_ORIGINS?: string;
  // Foundation Gateway & Transport (WP-P2-02A)
  CORE_INSTANCE_ID?: string;
  CORE_ISSUER?: string;
  CORE_SIGNING_PRIVATE_KEY_JWK?: string;
  CORE_SIGNING_KEY_ID?: string;
  GATEWAY_ALLOWED_ZONE_SUFFIX?: string;
  GATEWAY_REQUEST_TIMEOUT_MS?: string;
  PRIVATE_STORAGE?: R2Bucket;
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
