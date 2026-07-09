export interface Env {
  DB: D1Database;
  JWT_SECRET: string;
  STORAGE: R2Bucket;
  CACHE_KV: KVNamespace;
  CLOUDFLARE_API_TOKEN: string;
  CLOUDFLARE_ACCOUNT_ID: string;
  WORKER_NAME: string;
  SHOP_ID?: string;
  // Service Bindings — App Workers
  CRM_API: Fetcher;
  PM_API?: Fetcher;
}
