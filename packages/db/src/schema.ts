import { sqliteTable, integer, text, real, primaryKey, index } from 'drizzle-orm/sqlite-core';
import { sql } from 'drizzle-orm';

/**
 * WEBBIOS CORE KERNEL DATABASE SCHEMA
 * Version: 2.0.0
 * Engine: Cloudflare D1 (SQLite)
 * Prefix: wb_ (Core Kernel tables — never uninstalled)
 *
 * Architecture: 4-Layer
 *   Layer 1 — Core Kernel (wb_*)  ← THIS FILE
 *   Layer 2 — Web Foundation (web_*) — separate schema, installed as App
 *   Layer 3 — Solution Suites (com_*, edu_*, ...) — separate schemas
 *   Layer 4 — Blueprint (webbios.dev)
 *
 * Identity Hub: wb_users is the single source of truth for ALL user types
 * (admin, staff, customer, student, member, etc.)
 * Suites create profile extension tables that JOIN back to wb_users.id
 */

// ============================================================
// 1. wb_roles — Role definitions (system + custom)
// ============================================================
export const wbRoles = sqliteTable('wb_roles', {
  id: text('id').primaryKey(), // ULID
  name: text('name').notNull(), // e.g. "Owner", "Staff"
  slug: text('slug').notNull().unique(), // "owner", "admin", "staff", "customer"
  description: text('description'),
  isSystem: integer('is_system', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    slugIdx: index('idx_wb_roles_slug').on(table.slug),
  };
});

// ============================================================
// 2. wb_permissions — Permission definitions
// ============================================================
export const wbPermissions = sqliteTable('wb_permissions', {
  id: text('id').primaryKey(),
  name: text('name').notNull(), // e.g. "View settings"
  slug: text('slug').notNull().unique(), // "settings:view"
  groupName: text('group_name').notNull(), // "settings", "users", "apps"
  description: text('description'),
  sortOrder: integer('sort_order').notNull().default(0),
  translations: text('translations', { mode: 'json' }).default(sql`'{}'`), // e.g. {"en": "View settings", "vi": "..."}
}, (table) => {
  return {
    slugIdx: index('idx_wb_permissions_slug').on(table.slug),
    groupIdx: index('idx_wb_permissions_group').on(table.groupName),
  };
});

// ============================================================
// 3. wb_role_permissions — Many-to-Many (roles ↔ permissions)
// ============================================================
export const wbRolePermissions = sqliteTable('wb_role_permissions', {
  roleId: text('role_id').notNull().references(() => wbRoles.id, { onDelete: 'cascade' }),
  permissionId: text('permission_id').notNull().references(() => wbPermissions.id, { onDelete: 'cascade' }),
}, (table) => {
  return {
    pk: primaryKey({ columns: [table.roleId, table.permissionId] }),
    roleIdx: index('idx_wb_rp_role').on(table.roleId),
    permIdx: index('idx_wb_rp_perm').on(table.permissionId),
  };
});

// ============================================================
// 4. wb_users — Identity Hub (ALL user types)
// ============================================================
export const wbUsers = sqliteTable('wb_users', {
  id: text('id').primaryKey(), // ULID
  email: text('email').unique(),
  phone: text('phone'),
  username: text('username').unique(),
  passwordHash: text('password_hash').notNull(),
  firstName: text('first_name'),
  lastName: text('last_name'),
  avatarUrl: text('avatar_url'),
  dob: text('dob'), // YYYY-MM-DD
  gender: text('gender'), // male | female | other
  roleId: text('role_id').notNull().references(() => wbRoles.id),
  status: text('status').notNull().default('active'), // active | disabled | archived
  lastLoginAt: text('last_login_at'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    emailIdx: index('idx_wb_users_email').on(table.email),
    phoneIdx: index('idx_wb_users_phone').on(table.phone),
    usernameIdx: index('idx_wb_users_username').on(table.username),
    roleIdx: index('idx_wb_users_role').on(table.roleId),
    statusIdx: index('idx_wb_users_status').on(table.status),
  };
});

// ============================================================
// 4.5 wb_user_permissions — User specific permissions
// ============================================================
export const wbUserPermissions = sqliteTable('wb_user_permissions', {
  userId: text('user_id').notNull().references(() => wbUsers.id, { onDelete: 'cascade' }),
  permissionId: text('permission_id').notNull().references(() => wbPermissions.id, { onDelete: 'cascade' }),
}, (table) => {
  return {
    pk: primaryKey({ columns: [table.userId, table.permissionId] }),
    userIdx: index('idx_wb_up_user').on(table.userId),
    permIdx: index('idx_wb_up_perm').on(table.permissionId),
  };
});

// ============================================================
// 5. wb_sessions — Auth sessions for ALL user types
// ============================================================
export const wbSessions = sqliteTable('wb_sessions', {
  id: text('id').primaryKey(),
  userId: text('user_id').notNull().references(() => wbUsers.id, { onDelete: 'cascade' }),
  refreshToken: text('refresh_token').unique().notNull(),
  userAgent: text('user_agent'),
  ipAddress: text('ip_address'),
  expiresAt: text('expires_at').notNull(),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    userIdx: index('idx_wb_sessions_user').on(table.userId),
    tokenIdx: index('idx_wb_sessions_token').on(table.refreshToken),
    expiresIdx: index('idx_wb_sessions_expires').on(table.expiresAt),
  };
});

// ============================================================
// 6. wb_api_keys — Public API keys for third parties
// ============================================================
export const wbApiKeys = sqliteTable('wb_api_keys', {
  id: text('id').primaryKey(),
  name: text('name').notNull(), // e.g. "Mobile App", "ERP Sync"
  secretHash: text('secret_hash').unique().notNull(), // SHA-256 hash
  secretPrefix: text('secret_prefix').notNull(), // "wb_sk_a3f2..." (8 chars for identification)
  scopes: text('scopes', { mode: 'json' }).notNull().default(sql`'[]'`), // ["products:read","orders:write"]
  status: text('status').notNull().default('active'), // active | revoked
  createdBy: text('created_by').notNull().references(() => wbUsers.id),
  expiresAt: text('expires_at'), // NULL = no expiry
  lastUsedAt: text('last_used_at'),
  requestCount: integer('request_count').default(0),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    secretIdx: index('idx_wb_api_keys_secret').on(table.secretHash),
    statusIdx: index('idx_wb_api_keys_status').on(table.status),
  };
});

// ============================================================
// 7. wb_media — File uploads (R2)
// ============================================================
export const wbMedia = sqliteTable('wb_media', {
  id: text('id').primaryKey(),
  parentId: text('parent_id'), // ID of the parent folder
  filename: text('filename').notNull(),
  r2Key: text('r2_key').notNull().unique(), // Key on R2 bucket
  url: text('url').notNull(), // CDN URL
  mimeType: text('mime_type'),
  size: integer('size'), // bytes
  width: integer('width'), // pixels (images)
  height: integer('height'), // pixels (images)
  alt: text('alt'), // SEO alt text
  visibility: text('visibility').notNull().default('private'), // 'public' | 'private' (deny-by-default)
  storageBucket: text('storage_bucket').notNull().default('STORAGE'), // 'STORAGE' | 'PUBLIC_STORAGE'
  fileCount: integer('file_count').default(0), // used for folders
  folderCount: integer('folder_count').default(0), // used for folders
  uploadedBy: text('uploaded_by').references(() => wbUsers.id),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    typeIdx: index('idx_wb_media_type').on(table.mimeType),
    createdIdx: index('idx_wb_media_created').on(table.createdAt),
    parentIdx: index('idx_wb_media_parent').on(table.parentId),
    visibilityIdx: index('idx_wb_media_visibility').on(table.visibility),
    storageBucketIdx: index('idx_wb_media_storage_bucket').on(table.storageBucket),
  };
});

// ============================================================
// 9. wb_menus — Dashboard sidebar menu items
// ============================================================
export const wbMenus = sqliteTable('wb_menus', {
  id: text('id').primaryKey(),
  label: text('label').notNull(), // e.g. "Products", "Orders"
  icon: text('icon'), // Icon name: "package", "shopping-cart"
  path: text('path').notNull(), // Route: "/products"
  parentId: text('parent_id'), // Self-ref for sub-menus
  permissionSlug: text('permission_slug'), // "products:read"
  appSlug: text('app_slug'), // Suite/App owner: "commerce", "education"
  position: integer('position').notNull().default(0),
  isVisible: integer('is_visible', { mode: 'boolean' }).notNull().default(true),
  isSystem: integer('is_system', { mode: 'boolean' }).notNull().default(false),
  isCategory: integer('is_category', { mode: 'boolean' }).notNull().default(false),
  translations: text('translations', { mode: 'json' }).default(sql`'{}'`), // e.g. {"en": "Products", "vi": "..."}
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    parentIdx: index('idx_wb_menus_parent').on(table.parentId),
    appIdx: index('idx_wb_menus_app').on(table.appSlug),
    positionIdx: index('idx_wb_menus_position').on(table.position),
  };
});

// ============================================================
// 9. wb_settings — Key-value system configuration
// ============================================================
export const wbSettings = sqliteTable('wb_settings', {
  key: text('key').primaryKey(), // "site.name", "system.blueprint"
  value: text('value', { mode: 'json' }).notNull(),
  groupName: text('group_name').notNull(), // site | system | usage
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    groupIdx: index('idx_wb_settings_group').on(table.groupName),
  };
});

// ============================================================
// 10. wb_installed_apps — Installed Suites/Apps registry
// ============================================================
export const wbInstalledApps = sqliteTable('wb_installed_apps', {
  id: text('id').primaryKey(),
  slug: text('slug').unique().notNull(), // "commerce", "web-foundation"
  name: text('name').notNull(), // "Commerce Suite"
  version: text('version').notNull(), // "1.0.0"
  type: text('type').notNull().default('suite'), // suite | app | foundation
  author: text('author'),
  description: text('description'),
  iconUrl: text('icon_url'),
  workerName: text('worker_name'), // CF Worker name
  workerUrl: text('worker_url'), // CF Worker URL
  config: text('config', { mode: 'json' }), // App configuration
  permissionsRegistered: text('permissions_registered', { mode: 'json' }), // ["products:read",...]
  hooks: text('hooks', { mode: 'json' }), // ["order.created","order.paid"]
  menuConfig: text('menu_config', { mode: 'json' }), // Menu items registered
  tablesCreated: text('tables_created', { mode: 'json' }), // ["com_products","com_orders"]
  status: text('status').notNull().default('active'), // active | disabled
  installedAt: text('installed_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
});

// ============================================================
// 11. wb_audit_logs — Admin action audit trail
// ============================================================
export const wbAuditLogs = sqliteTable('wb_audit_logs', {
  id: text('id').primaryKey(),
  userId: text('user_id').references(() => wbUsers.id),
  action: text('action').notNull(), // view | create | update | delete | login | logout
  resourceType: text('resource_type').notNull(), // product | order | setting | user
  resourceId: text('resource_id'),
  resourceTitle: text('resource_title'),
  changes: text('changes', { mode: 'json' }), // JSON diff old/new
  route: text('route'), // API route
  method: text('method'), // HTTP method
  ipAddress: text('ip_address'),
  userAgent: text('user_agent'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    userIdx: index('idx_wb_audit_user').on(table.userId),
    actionIdx: index('idx_wb_audit_action').on(table.action),
    resourceIdx: index('idx_wb_audit_resource').on(table.resourceType, table.resourceId),
    createdIdx: index('idx_wb_audit_created').on(table.createdAt),
  };
});

// ============================================================
// 12. wb_webhooks — System Webhooks
// ============================================================
export const wbWebhooks = sqliteTable('wb_webhooks', {
  id: text('id').primaryKey(), // ULID
  name: text('name').notNull(), // Webhook display name
  url: text('url').notNull(), // Endpoint URL
  events: text('events', { mode: 'json' }).notNull().default(sql`'[]'`), // ["order.created", "user.registered"]
  secret: text('secret'), // Optional HMAC signing secret
  status: text('status').notNull().default('active'), // active | inactive
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    statusIdx: index('idx_wb_webhooks_status').on(table.status),
  };
});

// ============================================================
// 13. wb_cron_jobs — Background Tasks & Schedulers
// ============================================================
export const wbCronJobs = sqliteTable('wb_cron_jobs', {
  id: text('id').primaryKey(), // ULID
  name: text('name').notNull(), // Scheduled job display name
  taskType: text('task_type').notNull(), // 'http_request', 'app_event', 'system_cleanup'
  payload: text('payload', { mode: 'json' }).notNull().default(sql`'{}'`), // JSON config (url, method, app_slug...)
  cronExpression: text('cron_expression'), // "* * * * *" (NULL if run once)
  nextRunAt: text('next_run_at').notNull(), // ISO datetime
  status: text('status').notNull().default('active'), // active | paused | completed | failed
  lastRunAt: text('last_run_at'),
  lastError: text('last_error'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    statusNextRunIdx: index('idx_wb_cron_jobs_run').on(table.status, table.nextRunAt),
    taskTypeIdx: index('idx_wb_cron_jobs_type').on(table.taskType),
  };
});

// ============================================================
// 14. wb_stats — Generic Platform Statistics (Aggregated metrics)
// ============================================================
export const wbStats = sqliteTable('wb_stats', {
  appSlug: text('app_slug').notNull(), // 'crm', 'edu', 'com'
  entity: text('entity').notNull(), // 'supplier', 'order', 'product'
  metric: text('metric').notNull(), // 'total', 'status_active', 'status_archived'
  value: integer('value').notNull().default(0),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    pk: primaryKey({ columns: [table.appSlug, table.entity, table.metric] }),
  };
});

// ============================================================
// 15. wb_languages — Supported languages for the platform
// ============================================================
export const wbLanguages = sqliteTable('wb_languages', {
  code: text('code').primaryKey(), // 'vi', 'en'
  name: text('name').notNull(), // 'Tiếng Việt', 'English'
  nativeName: text('native_name').notNull(), // 'Tiếng Việt', 'English'
  flag: text('flag').notNull(), // 'vn', 'us'
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
});

// ============================================================
// 16. wb_notifications — Internal notifications
// ============================================================
export const wbNotifications = sqliteTable('wb_notifications', {
  id: text('id').primaryKey(), // ULID
  userId: text('user_id').references(() => wbUsers.id, { onDelete: 'cascade' }), // Nullable for global
  type: text('type').notNull().default('internal'), // internal, system, etc.
  title: text('title').notNull(),
  content: text('content').notNull(),
  link: text('link'),
  isRead: integer('is_read', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    userIdx: index('idx_wb_notifications_user').on(table.userId),
    createdIdx: index('idx_wb_notifications_created').on(table.createdAt),
    isReadIdx: index('idx_wb_notifications_read').on(table.isRead),
  };
});

// ============================================================
// 17. wb_ai_providers — AI Provider configurations (Cloudflare AI, Gemini, etc.)
// ============================================================
export const wbAiProviders = sqliteTable('wb_ai_providers', {
  id: text('id').primaryKey(),                         // ULID
  provider: text('provider').notNull(),                 // 'cloudflare' | 'gemini'
  displayName: text('display_name').notNull(),          // 'Cloudflare AI', 'Google Gemini'
  credentialsEnc: text('credentials_enc'),              // AES-256-GCM encrypted JSON: { apiKey, accountId }
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
  lastHealthCheck: text('last_health_check'),           // ISO timestamp
  healthStatus: text('health_status').notNull().default('unknown'), // 'healthy' | 'error' | 'unknown'
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    providerIdx: index('idx_wb_ai_providers_provider').on(table.provider),
    activeIdx: index('idx_wb_ai_providers_active').on(table.isActive),
  };
});

// ============================================================
// 18. wb_ai_model_configs — AI Model configurations per provider
// ============================================================
export const wbAiModelConfigs = sqliteTable('wb_ai_model_configs', {
  id: text('id').primaryKey(),                         // ULID
  providerId: text('provider_id').notNull().references(() => wbAiProviders.id, { onDelete: 'cascade' }),
  modelType: text('model_type').notNull(),              // 'chat' | 'embedding'
  modelId: text('model_id').notNull(),                  // '@cf/zhipuai/glm-4.7-flash' | 'gemini-2.5-flash'
  displayName: text('display_name').notNull(),          // 'GLM 4.7 Flash'
  maxTokens: integer('max_tokens').notNull().default(4096),
  temperature: real('temperature').notNull().default(0.7),
  dimensions: integer('dimensions'),                    // For embedding models only (768, 1024)
  isDefaultChat: integer('is_default_chat', { mode: 'boolean' }).notNull().default(false),
  isDefaultEmbedding: integer('is_default_embedding', { mode: 'boolean' }).notNull().default(false),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    providerIdx: index('idx_wb_ai_models_provider').on(table.providerId),
    typeIdx: index('idx_wb_ai_models_type').on(table.modelType),
    defaultChatIdx: index('idx_wb_ai_models_default_chat').on(table.isDefaultChat),
    defaultEmbedIdx: index('idx_wb_ai_models_default_embed').on(table.isDefaultEmbedding),
  };
});

// ============================================================
// 19. wb_chatbot_profiles — Configuration for each AI Bot
// ============================================================
export const wbChatbotProfiles = sqliteTable('wb_chatbot_profiles', {
  id: text('id').primaryKey(),                         // ULID
  name: text('name').notNull(),
  description: text('description'),
  type: text('type').notNull().default('public'),       // 'public' | 'internal'
  
  // AI Config references
  chatModelConfigId: text('chat_model_config_id').references(() => wbAiModelConfigs.id, { onDelete: 'set null' }),
  
  // Prompt & Behavior
  systemPrompt: text('system_prompt'),
  welcomeMessage: text('welcome_message').default('Xin chào! Tôi có thể giúp gì cho bạn?'),
  tone: text('tone').default('professional'),
  
  // Widget customization
  themeColor: text('theme_color').default('#6366f1'),
  avatarUrl: text('avatar_url'),
  position: text('position').default('bottom-right'),
  
  // Security
  visibility: text('visibility').default('public'),     // 'public', 'private', 'roles'
  allowedRoles: text('allowed_roles').default('[]'),    // JSON array of role IDs
  
  isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
  createdBy: text('created_by'),                        // User ID who created it
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    typeIdx: index('idx_wb_bot_profiles_type').on(table.type),
    activeIdx: index('idx_wb_bot_profiles_active').on(table.isActive),
  };
});

// ============================================================
// 20. wb_chatbot_knowledge — Data sources attached to a bot
// ============================================================
export const wbChatbotKnowledge = sqliteTable('wb_chatbot_knowledge', {
  id: text('id').primaryKey(),                         // ULID
  botId: text('bot_id').notNull().references(() => wbChatbotProfiles.id, { onDelete: 'cascade' }),
  sourceType: text('source_type').notNull(),            // 'wiki' | 'crm' | 'upload' | 'url'
  sourceId: text('source_id'),                          // ID of wiki article, file ID, etc.
  name: text('name').notNull(),                         // Display name for the source
  syncStatus: text('sync_status').default('pending'),   // 'pending' | 'synced' | 'error'
  lastSyncAt: text('last_sync_at'),
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    botIdx: index('idx_wb_bot_knowledge_bot').on(table.botId),
  };
});

// ============================================================
// 21. wb_chatbot_sessions — Chat conversation sessions
// ============================================================
export const wbChatbotSessions = sqliteTable('wb_chatbot_sessions', {
  id: text('id').primaryKey(),                         // ULID
  botId: text('bot_id').notNull().references(() => wbChatbotProfiles.id, { onDelete: 'cascade' }),
  userId: text('user_id'),                              // Internal user ID (if logged in)
  visitorId: text('visitor_id'),                        // Anonymous visitor ID (cookie based)
  title: text('title').default('New Chat'),             // Auto-generated from first message
  status: text('status').default('active'),             // 'active' | 'archived' | 'handoff'
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
  updatedAt: text('updated_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    botIdx: index('idx_wb_bot_sessions_bot').on(table.botId),
    userIdx: index('idx_wb_bot_sessions_user').on(table.userId),
    visitorIdx: index('idx_wb_bot_sessions_visitor').on(table.visitorId),
  };
});

// ============================================================
// 22. wb_chatbot_messages — Individual messages in a session
// ============================================================
export const wbChatbotMessages = sqliteTable('wb_chatbot_messages', {
  id: text('id').primaryKey(),                         // ULID
  sessionId: text('session_id').notNull().references(() => wbChatbotSessions.id, { onDelete: 'cascade' }),
  role: text('role').notNull(),                         // 'user' | 'assistant' | 'system'
  content: text('content').notNull(),
  tokensUsed: integer('tokens_used').default(0),
  latencyMs: integer('latency_ms').default(0),
  feedback: text('feedback'),                           // 'like' | 'dislike' | null
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    sessionIdx: index('idx_wb_bot_messages_session').on(table.sessionId),
  };
});

// ============================================================
// 23. wb_rag_data — RAG vector metadata
// ============================================================
export const wbRagData = sqliteTable('wb_rag_data', {
  id: text('id').primaryKey(),                         // ULID
  sourceType: text('source_type').notNull(),            // 'wiki' | 'crm' | 'pm'
  sourceId: text('source_id').notNull(),                // ID of wiki document, CRM product, etc.
  content: text('content').notNull(),                   // Text chunk content
  metadata: text('metadata', { mode: 'json' }),         // JSON metadata (e.g. title, tags)
  vectorId: text('vector_id'),                          // ID in Cloudflare Vectorize
  tokenCount: integer('token_count').default(0),        // Size of the chunk
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
}, (table) => {
  return {
    sourceIdx: index('idx_wb_rag_data_source').on(table.sourceType, table.sourceId),
  };
});

// ============================================================
// 24. wb_chatbot_templates — Pre-configured bot templates
// ============================================================
export const wbChatbotTemplates = sqliteTable('wb_chatbot_templates', {
  id: text('id').primaryKey(),                          // ULID or readable ID like 'customer-support'
  name: text('name').notNull(),
  description: text('description'),
  systemPrompt: text('system_prompt'),
  welcomeMessage: text('welcome_message'),
  themeColor: text('theme_color').default('#6366f1'),
  translations: text('translations', { mode: 'json' }), // i18n JSON: { "en": { "name": "...", "description": "..." } }
  createdAt: text('created_at').notNull().default(sql`(datetime('now'))`),
});

export * from './foundation-schema';
