import { Hono } from 'hono'
import { Env } from '../../bindings'
import { getDb } from '../../db'
import { wbSettings, wbLanguages } from '@webbios/db/src/schema'
import { eq, inArray } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'
import { checkPermission } from '../../middlewares/rbac'

async function mapPagesDomain(projectName: string, hostname: string, accountId: string, apiToken: string) {
  const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${projectName}/domains`, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${apiToken}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ name: hostname })
  });
  const data = await res.json() as any;
  if (!res.ok || !data.success) {
    if (data.errors?.[0]?.code === 8000013) return; // already exists
    throw new Error(data.errors?.[0]?.message || 'Failed to map Pages domain');
  }
}

async function deletePagesProject(projectName: string, accountId: string, apiToken: string) {
  await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${projectName}`, {
    method: 'DELETE',
    headers: { 'Authorization': `Bearer ${apiToken}` }
  });
}

const settingsApp = new Hono<{ Bindings: Env }>()

// Helper: Extract shopId from the request context
function getShopId(c: any): string {
  if (c.env.SHOP_ID) {
    return c.env.SHOP_ID;
  }
  return 'WEBBIOS_PLATFORM';
}

async function fetchLatestThemeVersion(slug: string): Promise<string> {
  try {
    const PLATFORM_API_URL = 'https://platform.webbios.dev';
    const res = await fetch(`${PLATFORM_API_URL}/api/v1/platform/marketplace/apps`);
    if (!res.ok) return '1.0.0';
    const data = await res.json() as any;
    if (data.success && data.data) {
      const theme = data.data.find((a: any) => a.slug === slug);
      if (theme && theme.latestVersion) return theme.latestVersion;
    }
  } catch (e) {
    console.error('[Wiki Deploy] Failed to fetch latest theme version:', e);
  }
  return '1.0.0'; // fallback
}

settingsApp.use('*', authMiddleware)

// Get settings list
settingsApp.get('/', checkPermission('settings:view'), async (c) => {
  const db = getDb(c.env.DB)
  const group = c.req.query('group')
  
  try {
    let query = db.select().from(wbSettings)
    if (group) {
      query = query.where(eq(wbSettings.groupName, group)) as any
    }
    
    const settings = await query.all()
    
    const result: Record<string, any> = {}
    for (const s of settings) {
      result[s.key] = s.value
    }
    
    return c.json({ success: true, data: result })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// Update settings (Upsert)
settingsApp.put('/', checkPermission('settings:edit'), async (c) => {
  const db = getDb(c.env.DB)
  
  try {
    const body = await c.req.json()
    const keys = Object.keys(body)
    if (keys.length === 0) return c.json({ success: true })
    
    for (const key of keys) {
      const val = body[key]
      
      await db.insert(wbSettings)
        .values({
          key: key,
          value: val,
          groupName: key.split('.')[0] || 'general'
        })
        .onConflictDoUpdate({
          target: wbSettings.key,
          set: {
            value: val,
            updatedAt: new Date().toISOString()
          }
        })
        .run()
    }
    
    // Lôgic deploy Wiki theme đã được dời đi hoặc gỡ bỏ khỏi settings.
    
    return c.json({ success: true, message: 'Settings updated successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// Check Wiki Deploy Status (Proxy to Platform API)
settingsApp.get('/wiki-deploy-status/:jobId', checkPermission('settings:view'), async (c) => {
  const jobId = c.req.param('jobId');
  const shopId = getShopId(c);
  const PLATFORM_API_URL = 'https://platform.webbios.dev';
  
  try {
    const platformRes = await fetch(`${PLATFORM_API_URL}/api/v1/platform/shops/${shopId}/install-logs`);
    const platformData = await platformRes.json() as any;
    
    if (platformData.success && platformData.logs) {
      const log = platformData.logs.find((l: any) => l.id === jobId);
      if (log) {
        return c.json({ success: true, status: log.status, errorMessage: log.errorMessage });
      }
    }
    return c.json({ success: false, error: 'Job not found' }, 404);
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});
// Get system languages
settingsApp.get('/languages', checkPermission('dashboard:view'), async (c) => {
  const db = getDb(c.env.DB)
  
  try {
    const languages = await db.select().from(wbLanguages).where(eq(wbLanguages.isActive, true)).all()
    return c.json({ success: true, data: languages })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

export default settingsApp
