import { Hono } from 'hono'
import { Env } from '../../bindings'
import { getDb } from '../../db'
import { wbSettings } from '@webbios/db/src/schema'
import { inArray } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'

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
// Raw OAuth access/refresh tokens are NEVER stored in Core D1; Core tracks only
// non-secret connection metadata and delegates token vaulting/revocation to Executor.
// ============================================================

const REQUIRED_CF_OAUTH_SCOPES = [
  'offline_access',
  'account-settings.read',
  'user-details.read',
  'zone.read',
  'dns.write',
  'd1.write',
  'page.write',
  'workers-scripts.admin',
  'workers-scripts.edit',
  'workers-scripts.content_read',
  'workers-scripts.metadata_read',
];

function bytesToBase64Url(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 1) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

cloudflareApp.get('/connection', async (c) => {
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
  const oauthClientConfigured = Boolean((c.env as unknown as Record<string, unknown>).CLOUDFLARE_OAUTH_CLIENT_ID);
  const status = map.get('cloudflare.oauth.status') || 'not_connected';
  return c.json({
    success: true,
    data: {
      status,
      oauthClientConfigured,
      accountName: map.get('cloudflare.oauth.accountName') || null,
      hasAccountBinding: Boolean(map.get('cloudflare.accountId') || c.env.CLOUDFLARE_ACCOUNT_ID),
      lastVerifiedAt: map.get('cloudflare.oauth.lastVerifiedAt') || null,
      authMode: status === 'connected' ? 'oauth' : 'unconnected',
    },
  });
});

cloudflareApp.post('/oauth/start', checkPermission('settings:edit'), async (c) => {
  const envAny = c.env as unknown as Record<string, unknown>;
  const clientId = typeof envAny.CLOUDFLARE_OAUTH_CLIENT_ID === 'string' ? envAny.CLOUDFLARE_OAUTH_CLIENT_ID.trim() : '';
  const redirectUri = typeof envAny.CLOUDFLARE_OAUTH_REDIRECT_URI === 'string' ? envAny.CLOUDFLARE_OAUTH_REDIRECT_URI.trim() : '';
  if (!clientId || !redirectUri) {
    return c.json(
      {
        success: false,
        error_code: 'CLOUDFLARE_OAUTH_NOT_CONFIGURED',
        error: 'Cloudflare OAuth client is not configured on this instance.',
      },
      503
    );
  }
  const verifier = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  const challenge = bytesToBase64Url(new Uint8Array(digest));
  const state = bytesToBase64Url(crypto.getRandomValues(new Uint8Array(24)));

  const authUrl = new URL('https://dash.cloudflare.com/oauth2/auth');
  authUrl.searchParams.set('response_type', 'code');
  authUrl.searchParams.set('client_id', clientId);
  authUrl.searchParams.set('redirect_uri', redirectUri);
  authUrl.searchParams.set('scope', REQUIRED_CF_OAUTH_SCOPES.join(' '));
  authUrl.searchParams.set('state', state);
  authUrl.searchParams.set('code_challenge', challenge);
  authUrl.searchParams.set('code_challenge_method', 'S256');

  return c.json({
    success: true,
    data: {
      authorizeUrl: authUrl.toString(),
      state,
      codeChallengeMethod: 'S256',
    },
  });
});

cloudflareApp.post('/oauth/disconnect', checkPermission('settings:edit'), async (c) => {
  const nowIso = new Date().toISOString();
  await c.env.DB.prepare(
    `INSERT INTO wb_settings (key, value, updated_at)
     VALUES ('cloudflare.oauth.status', '"revoked"', ?1)
     ON CONFLICT(key) DO UPDATE SET value = '"revoked"', updated_at = excluded.updated_at`
  )
    .bind(nowIso)
    .run();
  return c.json({
    success: true,
    data: { status: 'revoked', disconnectedAt: nowIso },
  });
});

export default cloudflareApp
