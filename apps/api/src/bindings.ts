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
}
