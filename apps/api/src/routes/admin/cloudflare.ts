import { Hono } from 'hono'
import { Env } from '../../bindings'
import { getDb } from '../../db'
import { wbSettings } from '@webbios/db/src/schema'
import { inArray } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'
import { resolveNormalizedHttpsBaseUrl, verifyAdminMutationOrigin } from '../../foundation/registry-repo'

const cloudflareApp = new Hono<{ Bindings: Env }>()

cloudflareApp.use('*', authMiddleware, checkPermission('settings:view'))

// Helper to query GraphQL API
async function fetchCloudflareGraphQL(accountId: string, apiToken: string, query: string, variables: any = {}) {
  const response = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query, variables }),
  })
  
  if (!response.ok) {
    throw new Error(`Cloudflare API Error: ${response.status} ${response.statusText}`)
  }
  
  const result: any = await response.json()
  if (result.errors && result.errors.length > 0) {
    throw new Error(result.errors[0].message)
  }
  
  return result.data
}

cloudflareApp.get('/quotas', async (c) => {
  const db = getDb(c.env.DB)
  
  try {
    // Get credentials from settings
    const settings = await db.select().from(wbSettings).where(inArray(wbSettings.key, ['cloudflare.accountId', 'cloudflare.apiToken'])).all()
    
    let accountId = ''
    let apiToken = ''
    
    for (const s of settings) {
      const rawVal = typeof s.value === 'string' ? s.value : String(s.value ?? '')
      try {
        const val = JSON.parse(rawVal)
        if (s.key === 'cloudflare.accountId') accountId = String(val)
        if (s.key === 'cloudflare.apiToken') apiToken = String(val)
      } catch (e) {
        if (s.key === 'cloudflare.accountId') accountId = rawVal
        if (s.key === 'cloudflare.apiToken') apiToken = rawVal
      }
    }
    
    // Fallback to env vars if settings not configured (for development/initial setup)
    if (!accountId && c.env.CLOUDFLARE_ACCOUNT_ID) accountId = c.env.CLOUDFLARE_ACCOUNT_ID

    if (!accountId || !apiToken) {
      return c.json({ success: false, error: 'Cloudflare credentials not configured', code: 'CREDENTIALS_MISSING' }, 400)
    }

    const today = new Date().toISOString().split('T')[0]
    const currentMonthStart = new Date(new Date().getFullYear(), new Date().getMonth(), 1).toISOString().split('T')[0]

    const query = `
      query GetQuotas($accountTag: string, $today: string, $monthStart: string) {
        viewer {
          accounts(filter: {accountTag: $accountTag}) {
            workersInvocationsAdaptive(limit: 10000, filter: {date_geq: $today}) {
              sum {
                requests
              }
              quantiles {
                cpuTimeP50
              }
            }
            d1AnalyticsAdaptiveGroups(limit: 10000, filter: {date_geq: $today}) {
              sum {
                readQueries
                writeQueries
                rowsRead
                rowsWritten
              }
            }
            d1StorageAdaptiveGroups(limit: 10000, filter: {date_geq: $monthStart}) {
              max {
                databaseSizeBytes
              }
            }
            r2OperationsAdaptiveGroups(limit: 10000, filter: {date_geq: $monthStart}) {
              sum {
                requests
              }
              dimensions {
                actionType
              }
            }
            r2StorageAdaptiveGroups(limit: 10000, filter: {date_geq: $monthStart}) {
              max {
                payloadSize
                metadataSize
              }
            }
            durableObjectsInvocationsAdaptiveGroups(limit: 10000, filter: {date_geq: $today}) {
              sum {
                requests
                wallTime
              }
            }
          }
        }
      }
    `

    const variables = {
      accountTag: accountId,
      today: today,
      monthStart: currentMonthStart
    }

    const data = await fetchCloudflareGraphQL(accountId, apiToken, query, variables)
    
    const accountData = data?.viewer?.accounts?.[0]
    if (!accountData) {
      return c.json({ 
        success: false, 
        error: 'No data returned from Cloudflare API. Please check if the API Token has "Account Analytics: Read" permissions and the Account ID is correct.', 
        code: 'NO_DATA',
        debug: { accountId, data } 
      }, 400)
    }

    // Safely extract sums with defaults to 0
    const workersSum = accountData.workersInvocationsAdaptive?.[0]?.sum || { requests: 0 }
    const workersQuantiles = accountData.workersInvocationsAdaptive?.[0]?.quantiles || { cpuTimeP50: 0 }
    const d1 = accountData.d1AnalyticsAdaptiveGroups?.[0]?.sum || { rowsRead: 0, rowsWritten: 0 }
    const d1Storage = accountData.d1StorageAdaptiveGroups?.[0]?.max || { databaseSizeBytes: 0 }
    
    let r2ClassA = 0
    let r2ClassB = 0
    const classAActions = ['ListBuckets', 'PutBucket', 'ListObjects', 'PutObject', 'CopyObject', 'CompleteMultipartUpload', 'CreateMultipartUpload', 'ListMultipartUploads', 'UploadPart', 'UploadPartCopy', 'ListParts', 'PutBucketEncryption', 'PutBucketCors', 'PutBucketLifecycleConfiguration']
    const classBActions = ['HeadBucket', 'HeadObject', 'GetObject', 'UsageSummary', 'GetBucketEncryption', 'GetBucketLocation', 'GetBucketCors', 'GetBucketLifecycleConfiguration']
    
    if (accountData.r2OperationsAdaptiveGroups) {
      for (const group of accountData.r2OperationsAdaptiveGroups) {
        if (classAActions.includes(group.dimensions?.actionType)) {
          r2ClassA += group.sum?.requests || 0
        } else if (classBActions.includes(group.dimensions?.actionType)) {
          r2ClassB += group.sum?.requests || 0
        }
      }
    }
    
    const r2Storage = accountData.r2StorageAdaptiveGroups?.[0]?.max || { payloadSize: 0, metadataSize: 0 }
    const doStats = accountData.durableObjectsInvocationsAdaptiveGroups?.[0]?.sum || { requests: 0, wallTime: 0 }

    // Format final object
    const result = {
      workers: {
        requests: workersSum.requests || 0,
        cpuTime: (workersQuantiles.cpuTimeP50 || 0) / 1000, // ms/req (P50 CPU time in milliseconds)
      },
      d1: {
        reads: d1.rowsRead || 0,
        writes: d1.rowsWritten || 0,
        storage: (d1Storage.databaseSizeBytes || 0) / (1024 * 1024 * 1024) // Convert bytes to GB
      },
      r2: {
        storage: ((r2Storage.payloadSize || 0) + (r2Storage.metadataSize || 0)) / (1024 * 1024 * 1024), // Convert to GB
        classA: r2ClassA,
        classB: r2ClassB
      },
      do: {
        requests: doStats.requests || 0,
        duration: (doStats.wallTime || 0) / 1000000, // microsec to sec
        sqlReads: 0
      }
    }

    return c.json({ success: true, data: result })

  } catch (err: any) {
    return c.json({ success: false, error: err.message, code: 'CLOUDFLARE_API_ERROR' }, 500)
  }
})

cloudflareApp.get('/domains', async (c) => {
  const db = getDb(c.env.DB)
  try {
    const settings = await db.select().from(wbSettings).where(inArray(wbSettings.key, ['cloudflare.accountId', 'cloudflare.apiToken'])).all()
    let accountId = ''
    let apiToken = ''
    for (const s of settings) {
      const rawVal = typeof s.value === 'string' ? s.value : String(s.value ?? '')
      try {
        const val = JSON.parse(rawVal)
        if (s.key === 'cloudflare.accountId') accountId = String(val)
        if (s.key === 'cloudflare.apiToken') apiToken = String(val)
      } catch (e) {
        if (s.key === 'cloudflare.accountId') accountId = rawVal
        if (s.key === 'cloudflare.apiToken') apiToken = rawVal
      }
    }
    if (!accountId && c.env.CLOUDFLARE_ACCOUNT_ID) accountId = c.env.CLOUDFLARE_ACCOUNT_ID;
    
    if (!accountId || !apiToken) {
       return c.json({ error: 'Cloudflare credentials not configured' }, 400);
    }
    
    const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/workers/domains`, {
      headers: { 'Authorization': `Bearer ${apiToken}` }
    });
    const data = await res.json();
    return c.json(data);
  } catch (e: any) {
    return c.json({ error: e.message });
  }
})

// ============================================================
// Cloudflare Self-Managed OAuth Connection Lifecycle (Zero Manual Tokens)
// Raw OAuth access/refresh tokens are NEVER stored in Core D1; Core enforces
// human session + Origin CSRF checks and delegates PKCE state, vaulting,
// refresh rotation, and remote revocation directly to the Executor OAuth Vault.
// ============================================================

const CF_OAUTH_CSRF_COOKIE = 'wb_cf_oauth_csrf';

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function getHumanPrincipal(c: any): { sub: string; sid: string } | null {
  const user = c.get('user');
  if (!user || user.authType !== 'jwt' || typeof user.sub !== 'string' || !user.sub || typeof user.sid !== 'string' || !user.sid) {
    return null;
  }
  return { sub: user.sub, sid: user.sid };
}

function parseCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    if (part.slice(0, idx).trim() === name) return part.slice(idx + 1).trim();
  }
  return null;
}

function resolveExecutorOAuthConfig(env: Env): { origin: string; token: string } | null {
  const base = resolveNormalizedHttpsBaseUrl(env.EXECUTOR_DISPATCH_URL);
  const token = (env.EXECUTOR_DISPATCH_TOKEN ?? '').trim();
  if (!base || !token) return null;
  return { origin: new URL(base).origin, token };
}

async function persistOAuthMetadataSetting(db: D1Database, key: string, value: string, nowIso: string): Promise<void> {
  await db
    .prepare(
      `INSERT INTO wb_settings (key, value, updated_at)
       VALUES (?1, ?2, ?3)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
    )
    .bind(key, JSON.stringify(value), nowIso)
    .run();
}

cloudflareApp.get('/connection', async (c) => {
  const execCfg = resolveExecutorOAuthConfig(c.env);
  if (execCfg) {
    try {
      const res = await fetch(`${execCfg.origin}/v1/oauth/status`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${execCfg.token}`, Accept: 'application/json' },
        redirect: 'manual',
      });
      const json = (await res.json().catch(() => null)) as { success?: boolean; data?: Record<string, unknown> } | null;
      if (res.ok && json?.success === true && json.data) {
        return c.json({
          success: true,
          data: {
            status: String(json.data.status ?? 'not_connected'),
            connected: json.data.connected === true,
            oauthClientConfigured: true,
            accountName: typeof json.data.cfAccountName === 'string' ? json.data.cfAccountName : null,
            hasAccountBinding: Boolean(json.data.cfAccountId || c.env.CLOUDFLARE_ACCOUNT_ID),
            lastVerifiedAt: typeof json.data.lastVerifiedAt === 'string' ? json.data.lastVerifiedAt : null,
            authMode: String(json.data.authMode ?? 'unconfigured'),
          },
        });
      }
    } catch {
      // Fall through to cached non-secret metadata if Executor is temporarily unreachable
    }
  }

  const db = getDb(c.env.DB);
  const rows = await db
    .select()
    .from(wbSettings)
    .where(inArray(wbSettings.key, ['cloudflare.oauth.status', 'cloudflare.oauth.accountName', 'cloudflare.oauth.lastVerifiedAt', 'cloudflare.accountId']))
    .all();
  const map = new Map<string, string>();
  for (const r of rows) {
    const raw = typeof r.value === 'string' ? r.value : String(r.value ?? '');
    try {
      map.set(r.key, String(JSON.parse(raw)));
    } catch {
      map.set(r.key, raw);
    }
  }
  const status = map.get('cloudflare.oauth.status') || 'not_connected';
  return c.json({
    success: true,
    data: {
      status,
      connected: status === 'connected',
      oauthClientConfigured: Boolean(execCfg),
      accountName: map.get('cloudflare.oauth.accountName') || null,
      hasAccountBinding: Boolean(map.get('cloudflare.accountId') || c.env.CLOUDFLARE_ACCOUNT_ID),
      lastVerifiedAt: map.get('cloudflare.oauth.lastVerifiedAt') || null,
      authMode: status === 'connected' ? 'oauth' : 'unconnected',
    },
  });
});

cloudflareApp.post('/oauth/start', checkPermission('settings:edit'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status);
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json({ success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Cloudflare OAuth requires a human session JWT.' }, 403);
  }
  const execCfg = resolveExecutorOAuthConfig(c.env);
  if (!execCfg) {
    return c.json(
      { success: false, error_code: 'CLOUDFLARE_OAUTH_NOT_CONFIGURED', error: 'Executor OAuth Vault is not configured on this instance.' },
      503
    );
  }

  const csrfNonce = `cfcsrf_${bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)))}`;
  let execRes: Response;
  try {
    execRes = await fetch(`${execCfg.origin}/v1/oauth/start`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${execCfg.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ csrfNonce }),
      redirect: 'manual',
    });
  } catch {
    return c.json({ success: false, error_code: 'EXECUTOR_UNREACHABLE', error: 'Unable to reach Executor OAuth service.' }, 502);
  }

  const execJson = (await execRes.json().catch(() => null)) as {
    success?: boolean;
    error_code?: string;
    error?: string;
    data?: { authorizeUrl?: string; state?: string; expiresAt?: string };
  } | null;
  if (!execRes.ok || execJson?.success !== true || !execJson.data?.authorizeUrl) {
    return c.json(
      {
        success: false,
        error_code: execJson?.error_code || 'OAUTH_START_FAILED',
        error: execJson?.error || 'Failed to initiate Cloudflare OAuth authorization.',
      },
      execRes.status >= 400 && execRes.status < 600 ? (execRes.status as 400 | 502 | 503) : 502
    );
  }

  const res = c.json({
    success: true,
    data: {
      authorizeUrl: execJson.data.authorizeUrl,
      state: execJson.data.state,
      expiresAt: execJson.data.expiresAt,
      codeChallengeMethod: 'S256',
    },
  });
  res.headers.append(
    'Set-Cookie',
    `${CF_OAUTH_CSRF_COOKIE}=${csrfNonce}; Path=/v1/admin/cloudflare; HttpOnly; Secure; SameSite=Lax; Max-Age=900`
  );
  return res;
});

cloudflareApp.post('/oauth/callback', checkPermission('settings:edit'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status);
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json({ success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Completing Cloudflare OAuth requires a human session JWT.' }, 403);
  }
  const execCfg = resolveExecutorOAuthConfig(c.env);
  if (!execCfg) {
    return c.json({ success: false, error_code: 'CLOUDFLARE_OAUTH_NOT_CONFIGURED', error: 'Executor OAuth Vault is not configured.' }, 503);
  }

  const csrfNonce = parseCookieValue(c.req.header('cookie'), CF_OAUTH_CSRF_COOKIE);
  if (!csrfNonce) {
    return c.json({ success: false, error_code: 'OAUTH_CSRF_COOKIE_MISSING', error: 'Missing Cloudflare OAuth browser CSRF cookie.' }, 403);
  }

  const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
  const code = typeof body?.code === 'string' ? body.code.trim() : '';
  const state = typeof body?.state === 'string' ? body.state.trim() : '';
  if (!code || !state) {
    return c.json({ success: false, error_code: 'INVALID_OAUTH_CALLBACK', error: 'Authorization code and state are required.' }, 400);
  }

  let execRes: Response;
  try {
    execRes = await fetch(`${execCfg.origin}/v1/oauth/complete`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${execCfg.token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ code, state, csrfNonce }),
      redirect: 'manual',
    });
  } catch {
    return c.json({ success: false, error_code: 'EXECUTOR_UNREACHABLE', error: 'Unable to reach Executor OAuth service.' }, 502);
  }

  const execJson = (await execRes.json().catch(() => null)) as {
    success?: boolean;
    error_code?: string;
    error?: string;
    data?: { cfAccountName?: string | null; lastVerifiedAt?: string | null; status?: string };
  } | null;
  if (!execRes.ok || execJson?.success !== true) {
    return c.json(
      {
        success: false,
        error_code: execJson?.error_code || 'OAUTH_COMPLETE_FAILED',
        error: execJson?.error || 'Failed to complete Cloudflare authorization.',
      },
      execRes.status >= 400 && execRes.status < 600 ? (execRes.status as 400 | 403 | 422 | 502) : 502
    );
  }

  const nowIso = new Date().toISOString();
  await persistOAuthMetadataSetting(c.env.DB, 'cloudflare.oauth.status', 'connected', nowIso);
  if (execJson.data?.cfAccountName) {
    await persistOAuthMetadataSetting(c.env.DB, 'cloudflare.oauth.accountName', execJson.data.cfAccountName, nowIso);
  }
  await persistOAuthMetadataSetting(c.env.DB, 'cloudflare.oauth.lastVerifiedAt', execJson.data?.lastVerifiedAt ?? nowIso, nowIso);

  const res = c.json({
    success: true,
    data: {
      status: 'connected',
      connected: true,
      accountName: execJson.data?.cfAccountName ?? null,
      lastVerifiedAt: execJson.data?.lastVerifiedAt ?? nowIso,
    },
  });
  res.headers.append(
    'Set-Cookie',
    `${CF_OAUTH_CSRF_COOKIE}=; Path=/v1/admin/cloudflare; HttpOnly; Secure; SameSite=Lax; Max-Age=0`
  );
  return res;
});

cloudflareApp.post('/oauth/disconnect', checkPermission('settings:edit'), async (c) => {
  const originCheck = verifyAdminMutationOrigin(c.req.header('origin'), c.env.CORE_ADMIN_ORIGIN, c.req.url);
  if (!originCheck.ok) {
    const err = originCheck as { ok: false; status: 403; code: string; error: string };
    return c.json({ success: false, error_code: err.code, error: err.error }, err.status);
  }
  const actor = getHumanPrincipal(c);
  if (!actor) {
    return c.json({ success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Disconnecting Cloudflare OAuth requires a human session JWT.' }, 403);
  }
  const execCfg = resolveExecutorOAuthConfig(c.env);
  if (!execCfg) {
    return c.json({ success: false, error_code: 'CLOUDFLARE_OAUTH_NOT_CONFIGURED', error: 'Executor OAuth Vault is not configured.' }, 503);
  }

  let execRes: Response;
  try {
    execRes = await fetch(`${execCfg.origin}/v1/oauth/revoke`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${execCfg.token}`, Accept: 'application/json' },
      redirect: 'manual',
    });
  } catch {
    return c.json(
      {
        success: false,
        error_code: 'CLOUDFLARE_REMOTE_REVOKE_FAILED',
        error: 'Could not reach Executor to revoke Cloudflare tokens; connection status preserved for retry.',
      },
      502
    );
  }

  const execJson = (await execRes.json().catch(() => null)) as { success?: boolean; error_code?: string; error?: string } | null;
  if (!execRes.ok || execJson?.success !== true) {
    return c.json(
      {
        success: false,
        error_code: execJson?.error_code || 'CLOUDFLARE_REMOTE_REVOKE_FAILED',
        error: execJson?.error || 'Cloudflare remote token revocation failed; local status preserved for retry.',
      },
      502
    );
  }

  const nowIso = new Date().toISOString();
  await persistOAuthMetadataSetting(c.env.DB, 'cloudflare.oauth.status', 'revoked', nowIso);
  return c.json({
    success: true,
    data: { status: 'revoked', remoteRevoked: true, disconnectedAt: nowIso },
  });
});

export default cloudflareApp
