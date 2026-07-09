import { Hono } from 'hono'
import { Env } from '../../bindings'
import { getDb } from '../../db'
import { wbSettings, wbLanguages } from '@webbios/db/src/schema'
import { eq, inArray } from 'drizzle-orm'
import { authMiddleware } from '../../middlewares/auth'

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
settingsApp.get('/', async (c) => {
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
settingsApp.put('/', async (c) => {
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
    
    // Xử lý deploy Wiki theme khi public_enabled hoặc domain thay đổi
    if ('wiki.public_enabled' in body || 'wiki.domain' in body) {
      const isEnabled = body['wiki.public_enabled'] === 'true';
      const domain = body['wiki.domain'];
      
      // Lấy Cloudflare credentials từ DB settings trước, fallback về env vars
      const cfSettings = await db.select().from(wbSettings).where(inArray(wbSettings.key, ['cloudflare.accountId', 'cloudflare.apiToken'])).all()
      let accountId = c.env.CLOUDFLARE_ACCOUNT_ID
      let apiToken = c.env.CLOUDFLARE_API_TOKEN
      
      for (const s of cfSettings) {
        try {
          const parsed = JSON.parse(s.value)
          if (s.key === 'cloudflare.accountId') accountId = parsed
          if (s.key === 'cloudflare.apiToken') apiToken = parsed
        } catch {
          if (s.key === 'cloudflare.accountId') accountId = s.value
          if (s.key === 'cloudflare.apiToken') apiToken = s.value
        }
      }
      
      if (!accountId || !apiToken) {
        console.error('[Wiki Deploy] Missing CF credentials. accountId:', !!accountId, 'apiToken:', !!apiToken);
        throw new Error('Chưa cấu hình Cloudflare API Token. Vui lòng cập nhật thông tin này trong Cài đặt Hệ thống trước.');
      }

      // shopId phải khớp với giá trị trong pltShops trên Platform DB
      const shopId = getShopId(c);
      const safeShopId = shopId.toLowerCase().replace(/[^a-z0-9]/g, '-');
      const projectName = `wb-theme-wiki01-${safeShopId}`;
      const PLATFORM_API_URL = 'https://platform.webbios.dev';
      const THEME_VERSION = await fetchLatestThemeVersion('wiki01');

      console.log(`[Wiki Deploy] isEnabled=${isEnabled}, domain=${domain}, projectName=${projectName}, shopId=${shopId}`);

      if (isEnabled && domain) {
        // 1. Tạo Pages project + attach custom domain + trigger deploy
        try {
          // Tạo Pages Project nếu chưa có
          console.log(`[Wiki Deploy] Creating Pages project: ${projectName}`);
          const createRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects`, {
            method: 'POST',
            headers: { 'Authorization': `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: projectName, production_branch: "main" })
          });
          const createData = await createRes.json() as any;
          if (!createRes.ok && createData.errors?.[0]?.code !== 8000009) {
            // 8000009 = project already exists → OK
            console.error('[Wiki Deploy] Create project response:', JSON.stringify(createData));
          } else {
            console.log(`[Wiki Deploy] Pages project ready: ${projectName}`);
          }
          
          // Attach custom domain
          console.log(`[Wiki Deploy] Mapping domain: ${domain} -> ${projectName}`);
          await mapPagesDomain(projectName, domain, accountId, apiToken);
          console.log(`[Wiki Deploy] Domain mapped successfully`);

          // Trigger deploy via Platform push-update
          console.log(`[Wiki Deploy] Triggering push-update: shopId=${shopId}, version=${THEME_VERSION}`);
          const platformRes = await fetch(`${PLATFORM_API_URL}/api/v1/platform/shops/${shopId}/push-update`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ type: 'theme', targetId: 'wiki01', version: THEME_VERSION })
          });
          
          const platformData = await platformRes.json() as any;
          if (!platformRes.ok) {
            console.error(`[Wiki Deploy] push-update failed (${platformRes.status}):`, platformData);
          } else {
            console.log(`[Wiki Deploy] push-update success:`, platformData);
            return c.json({ success: true, jobId: platformData.jobId });
          }
        } catch (e: any) {
          console.error('[Wiki Deploy] Failed to setup wiki theme deployment:', e.message)
          throw new Error(`Cấu hình được lưu nhưng triển khai giao diện thất bại: ${e.message}`)
        }
      } else if (!isEnabled) {
        // User tắt công tắc -> Xoá project để giải phóng tài nguyên
        try {
          console.log(`[Wiki Deploy] Deleting Pages project: ${projectName}`);
          const deleteRes = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/pages/projects/${projectName}`, {
            method: 'DELETE',
            headers: { 'Authorization': `Bearer ${apiToken}` }
          });
          const deleteData = await deleteRes.text();
          console.log(`[Wiki Deploy] Delete response (${deleteRes.status}):`, deleteData);
          
          // Gỡ domain trong setting db
          await db.delete(wbSettings).where(eq(wbSettings.key, 'wiki.domain')).run();
          console.log(`[Wiki Deploy] Cleaned up wiki.domain from settings`);
        } catch (e: any) {
          console.error('[Wiki Deploy] Failed to delete wiki pages project:', e.message);
        }
      }
    }
    
    return c.json({ success: true, message: 'Settings updated successfully' })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

// Check Wiki Deploy Status (Proxy to Platform API)
settingsApp.get('/wiki-deploy-status/:jobId', async (c) => {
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
settingsApp.get('/languages', async (c) => {
  const db = getDb(c.env.DB)
  
  try {
    const languages = await db.select().from(wbLanguages).where(eq(wbLanguages.isActive, true)).all()
    return c.json({ success: true, data: languages })
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500)
  }
})

export default settingsApp
