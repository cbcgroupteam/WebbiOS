import { Hono } from 'hono';
import { Env } from '../../bindings';
import { getDb } from '../../db';
import { wbInstalledApps, wbMenus, wbSettings, wbStats } from '@webbios/db/src/schema';
import { eq, inArray } from 'drizzle-orm';

async function getCloudflareCredentials(c: any, db: any) {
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
  return { cfAccountId: accountId, cfToken: apiToken }
}

const PLATFORM_API_URL = 'https://platform.webbios.dev';

const app = new Hono<{ Bindings: Env }>();

// Helper: Fetch marketplace apps and enrich with latest version from R2
async function fetchMarketplaceApps(): Promise<any[]> {
  try {
    const res = await fetch(`${PLATFORM_API_URL}/api/v1/platform/marketplace/apps`, {
      method: 'GET',
      headers: { 'Content-Type': 'application/json' }
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    const apps: any[] = data.success && data.data ? data.data : [];

    return apps;
  } catch {
    return [];
  }
}

// Helper: Compare semver versions (returns true if v2 > v1)
function isNewerVersion(v1: string, v2: string): boolean {
  const parts1 = v1.split('.').map(Number);
  const parts2 = v2.split('.').map(Number);
  for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
    const a = parts1[i] || 0;
    const b = parts2[i] || 0;
    if (b > a) return true;
    if (b < a) return false;
  }
  return false;
}

// Helper: Extract shopId from the request context
function getShopId(c: any): string {
  if (c.env.SHOP_ID) {
    return c.env.SHOP_ID;
  }
  return 'WEBBIOS_PLATFORM';
}

// Get installed apps (with update info)
app.get('/', async (c) => {
  try {
    const db = getDb(c.env.DB);
    const apps = await db.select().from(wbInstalledApps);

    // Fetch marketplace apps enriched with latestVersion from R2
    const marketplaceApps = await fetchMarketplaceApps();

    const data = apps.map(app => {
      // Find corresponding marketplace app
      const marketApp = marketplaceApps.find(
        (ma: any) => ma.slug === app.slug || ma.id === app.id
      );

      // latestVersion from R2 scan (e.g. "v1.0.2"), normalize to strip leading 'v'
      const rawLatest = marketApp?.latestVersion || marketApp?.version || app.version;
      const latestVersion = rawLatest.startsWith('v') ? rawLatest.slice(1) : rawLatest;
      const hasUpdate = isNewerVersion(app.version, latestVersion);

      return {
        ...app,
        status: app.status === 'active' || app.status === 'running' ? 'running' : 'stopped',
        vendor: app.author || 'WebbiOS',
        icon: marketApp?.iconUrl || app.iconUrl || '📦',
        latestVersion,
        hasUpdate
      };
    });

    return c.json({ success: true, data });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// Check for updates (compare installed vs marketplace)
app.get('/check-updates', async (c) => {
  try {
    const db = getDb(c.env.DB);
    const installedApps = await db.select().from(wbInstalledApps);
    const marketplaceApps = await fetchMarketplaceApps();

    const updates = installedApps
      .map(app => {
        const marketApp = marketplaceApps.find(
          (ma: any) => ma.slug === app.slug || ma.id === app.id
        );
        if (!marketApp) return null;

        const rawLatest = marketApp.latestVersion || marketApp.version || app.version;
        const latestVersion = rawLatest.startsWith('v') ? rawLatest.slice(1) : rawLatest;
        if (!isNewerVersion(app.version, latestVersion)) return null;

        return {
          id: app.id,
          slug: app.slug,
          name: app.name,
          currentVersion: app.version,
          latestVersion,
          changelog: marketApp.changelog || null
        };
      })
      .filter(Boolean);

    return c.json({ success: true, data: updates });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// Uninstall app (also deletes Cloudflare Pages project & menus)
app.delete('/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const db = getDb(c.env.DB);

    // 1. Get app info before deleting
    const [appInfo] = await db.select().from(wbInstalledApps).where(eq(wbInstalledApps.id, id));

    if (!appInfo) {
      return c.json({ success: false, error: 'App not found' }, 404);
    }

    // 2. Trigger app's internal uninstall hook BEFORE deleting Pages project
    if (appInfo.workerUrl) {
      try {
        console.log(`Triggering uninstall hook for ${appInfo.slug} at ${appInfo.workerUrl}`);
        const uninstallRes = await fetch(`${appInfo.workerUrl}/api/internal/uninstall`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            // Send JWT secret to authenticate the internal request
            'x-webbios-internal-token': c.env.JWT_SECRET
          }
        });

        if (uninstallRes.ok) {
          console.log(`✅ Successfully executed uninstall hook for ${appInfo.slug}`);
        } else {
          console.warn(`Uninstall hook for ${appInfo.slug} returned ${uninstallRes.status}`);
        }
      } catch (err) {
        console.warn(`Failed to call uninstall hook for ${appInfo.slug}:`, err);
      }
    }

    // 3. Database Cleanup (Drop tables specific to this app)
    if (appInfo.slug) {
      try {
        const prefix = `${appInfo.slug}_`;
        console.log(`Cleaning up D1 tables with prefix: ${prefix}`);

        // Query sqlite_master directly using raw D1 binding
        const stmt = c.env.DB.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE ?");
        const { results } = await stmt.bind(`${prefix}%`).all<{ name: string }>();

        if (results && results.length > 0) {
          console.log(`Found ${results.length} tables to delete:`, results.map(r => r.name).join(', '));

          // Try batch drop first with defer_foreign_keys
          // This perfectly handles foreign key dependencies by deferring constraint checks until the end of the transaction
          try {
            const dropStatements = results.map(r => `DROP TABLE IF EXISTS ${r.name};`).join('\n');
            const execQuery = `PRAGMA defer_foreign_keys = ON;\n${dropStatements}`;
            console.log(`Attempting batch drop...`);
            await c.env.DB.exec(execQuery);
          } catch (batchErr) {
            console.warn(`Batch drop failed (likely due to corrupt schema or missing referenced tables). Falling back to iterative drop:`, batchErr);

            // Fallback: Iterative drop with retries to resolve dependencies
            let remaining = results.map(r => r.name);
            let lastRemainingCount = remaining.length + 1;

            while (remaining.length > 0 && remaining.length < lastRemainingCount) {
              lastRemainingCount = remaining.length;
              const failed = [];
              for (const tableName of remaining) {
                try {
                  console.log(`Fallback: Dropping table ${tableName}...`);
                  await c.env.DB.prepare(`DROP TABLE IF EXISTS ${tableName}`).run();
                } catch (dropErr) {
                  failed.push(tableName);
                }
              }
              remaining = failed;
            }
            if (remaining.length > 0) {
              console.warn(`Could not drop ${remaining.length} tables due to permanent constraint locks or missing referenced tables:`, remaining);
            }
          }

          console.log(`✅ Database cleanup completed for ${appInfo.slug}`);
        } else {
          console.log(`No tables found with prefix ${prefix}`);
        }
      } catch (dbErr) {
        console.warn(`Failed to clean up tables for ${appInfo.slug}:`, dbErr);
      }
    }

    // 4. Try to delete Cloudflare Pages project
    const { cfToken, cfAccountId } = await getCloudflareCredentials(c, db);

    if (cfToken && cfAccountId && appInfo.workerUrl) {
      try {
        // Extract Pages project name from workerUrl
        // URL format: https://wb-app-crm-wbshop9050.pages.dev
        const urlObj = new URL(appInfo.workerUrl);
        const hostname = urlObj.hostname; // wb-app-crm-wbshop9050.pages.dev
        const projectName = hostname.split('.')[0]; // wb-app-crm-wbshop9050

        if (projectName) {
          console.log(`Deleting Cloudflare Pages project: ${projectName}`);

          const deleteRes = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/pages/projects/${projectName}`,
            {
              method: 'DELETE',
              headers: {
                'Authorization': `Bearer ${cfToken}`,
                'Content-Type': 'application/json'
              }
            }
          );

          const deleteData: any = await deleteRes.json().catch(() => ({}));
          if (!deleteRes.ok) {
            console.warn(`Failed to delete Pages project ${projectName}:`, deleteData);
            // Don't block uninstall if CF deletion fails
          } else {
            console.log(`✅ Deleted Cloudflare Pages project: ${projectName}`);
          }
        }
      } catch (cfErr) {
        console.warn('Failed to delete Cloudflare Pages project:', cfErr);
        // Continue with local uninstall even if CF cleanup fails
      }
    }

    if (appInfo.slug) {
      await db.delete(wbMenus).where(eq(wbMenus.appSlug, appInfo.slug));
      try {
        await db.delete(wbStats).where(eq(wbStats.appSlug, appInfo.slug));
      } catch (statsErr) {
        console.warn('Failed to clean up wbStats:', statsErr);
      }
    }
    await db.delete(wbInstalledApps).where(eq(wbInstalledApps.id, id));

    return c.json({ success: true, message: 'App uninstalled and resources cleaned up' });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

app.post('/:id/toggle-status', async (c) => {
  try {
    const id = c.req.param('id');
    const db = getDb(c.env.DB);

    const [appInfo] = await db.select().from(wbInstalledApps).where(eq(wbInstalledApps.id, id));
    if (!appInfo) {
      return c.json({ success: false, error: 'App not found' }, 404);
    }

    const newStatus = appInfo.status === 'active' ? 'stopped' : 'active';
    await db.update(wbInstalledApps).set({ status: newStatus }).where(eq(wbInstalledApps.id, id));

    // Also update visibility of menus based on app status
    if (appInfo.slug) {
      await db.update(wbMenus)
        .set({ isVisible: newStatus === 'active' })
        .where(eq(wbMenus.appSlug, appInfo.slug));
    }

    return c.json({ success: true, status: newStatus });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

app.post('/install', async (c) => {
  try {
    const body = await c.req.json();
    const { shopId, version, targetId } = body;

    if (!shopId || !version || !targetId) {
      return c.json({ success: false, error: 'Missing required fields' }, 400);
    }

    const db = getDb(c.env.DB);
    const { cfToken, cfAccountId } = await getCloudflareCredentials(c, db);

    // 1. Verify the zip exists in R2 (only for platform instance with central STORAGE binding)
    if (c.env.INSTANCE_TYPE === 'platform' && c.env.STORAGE) {
      const versionNorm = version.startsWith('v') ? version.substring(1) : version;
      const zipKey = `webbios-apps/${targetId}/webbios-app-${targetId}-${versionNorm}.zip`;
      const altZipKey = `webbios-apps/${targetId}/webbios-apps-${targetId}-${versionNorm}.zip`;
      let zipExists = false;
      try {
        const r2Obj = (await c.env.STORAGE.head(zipKey)) || (await c.env.STORAGE.head(altZipKey));
        zipExists = r2Obj !== null;
      } catch {
        zipExists = false;
      }

      if (!zipExists) {
        return c.json({
          success: false,
          error: `Version ${version} of app ${targetId} has not been uploaded to the repository. Expected file: ${zipKey}`
        }, 400);
      }
    }

    // 2. Determine the Pages project name and workerUrl
    const safeShopId = shopId.toLowerCase().replace(/[^a-z0-9]/g, '-');
    const projectName = `wb-app-${targetId.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${safeShopId}`;
    const workerUrl = `https://${projectName}.pages.dev`;

    // 3. Ensure Cloudflare Pages project exists
    if (cfToken && cfAccountId) {
      try {
        const checkRes = await fetch(
          `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/pages/projects/${projectName}`,
          { headers: { 'Authorization': `Bearer ${cfToken}` } }
        );
        if (!checkRes.ok) {
          // Project doesn't exist, create it
          console.log(`Creating Pages project: ${projectName}`);
          const createRes = await fetch(
            `https://api.cloudflare.com/client/v4/accounts/${cfAccountId}/pages/projects`,
            {
              method: 'POST',
              headers: { 'Authorization': `Bearer ${cfToken}`, 'Content-Type': 'application/json' },
              body: JSON.stringify({ name: projectName, production_branch: 'main' })
            }
          );
          const createData: any = await createRes.json();
          if (!createRes.ok) {
            console.warn(`Warning: Could not create Pages project ${projectName}:`, createData);
          } else {
            console.log(`✅ Created Pages project: ${projectName}`);
          }
        }
      } catch (cfErr) {
        console.warn('CF Pages check/create warning:', cfErr);
      }
    }

    // 4. Insert or update app record in DB immediately
    const appMetadata = getAppMetadata(targetId, version, shopId);

    await db.insert(wbInstalledApps).values(appMetadata).onConflictDoUpdate({
      target: wbInstalledApps.id,
      set: { workerUrl: appMetadata.workerUrl, version: appMetadata.version, status: 'installing' }
    });

    // 5. Add menus for known apps
    await insertAppMenus(db, targetId);

    // 5.1 If targetId is crm, initialize schema via D1 directly & CRM Worker Service Binding
    if (targetId === 'crm') {
      try {
        await db.run(sql`
          CREATE TABLE IF NOT EXISTS \`crm_shops\` (
            \`id\` text PRIMARY KEY NOT NULL,
            \`name\` text NOT NULL,
            \`slug\` text,
            \`website\` text,
            \`status\` text DEFAULT 'active',
            \`created_at\` text DEFAULT (datetime('now'))
          );
        `);
        await db.run(sql`
          CREATE TABLE IF NOT EXISTS \`crm_order_sources\` (
            \`id\` text PRIMARY KEY NOT NULL,
            \`name\` text NOT NULL,
            \`code\` text NOT NULL UNIQUE,
            \`status\` text DEFAULT 'active',
            \`created_at\` text DEFAULT (datetime('now'))
          );
        `);
        await db.run(sql`
          CREATE TABLE IF NOT EXISTS \`crm_payment_methods\` (
            \`id\` text PRIMARY KEY NOT NULL,
            \`name\` text NOT NULL,
            \`code\` text NOT NULL UNIQUE,
            \`description\` text,
            \`status\` text DEFAULT 'active',
            \`created_at\` text DEFAULT (datetime('now'))
          );
        `);
        await db.run(sql`
          INSERT OR IGNORE INTO \`crm_shops\` (id, name, slug, website) VALUES
          ('shop_0', 'Gian hàng mặc định', 'default', 'default');
        `);
        await db.run(sql`
          INSERT OR IGNORE INTO \`crm_order_sources\` (id, name, code) VALUES
          ('src_1', 'Website', 'website'),
          ('src_2', 'Facebook', 'facebook'),
          ('src_3', 'Instagram', 'instagram'),
          ('src_4', 'Telegram', 'telegram'),
          ('src_5', 'TikTok', 'tiktok'),
          ('src_6', 'Shopee', 'shopee'),
          ('src_7', 'Lazada', 'lazada'),
          ('src_8', 'Zalo', 'zalo'),
          ('src_9', 'Khác', 'other');
        `);
        await db.run(sql`
          INSERT OR IGNORE INTO \`crm_payment_methods\` (id, name, code) VALUES
          ('pm_1', 'Thanh toán khi nhận hàng (COD)', 'cod'),
          ('pm_2', 'Chuyển khoản ngân hàng', 'bank_transfer'),
          ('pm_3', 'Tiền mặt', 'cash'),
          ('pm_4', 'Quẹt thẻ POS', 'card_pos'),
          ('pm_5', 'Ví điện tử Momo / VNPay', 'e_wallet');
        `);
        if (c.env.CRM_API) {
          await c.env.CRM_API.fetch('https://wb-api-crm.internal/migrate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' }
          }).catch(() => { });
        }
        console.log('✅ CRM DB schema initialized in D1 successfully');
      } catch (schemaErr) {
        console.error('Failed to initialize CRM schema:', schemaErr);
      }
    }

    // 5.2 If targetId is pm, initialize schema via PM Worker Service Binding
    if (targetId === 'pm' && c.env.PM_API) {
      try {
        const migrateRes = await c.env.PM_API.fetch('https://wb-api-pm.internal/migrate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const migrateData: any = await migrateRes.json().catch(() => ({}));
        console.log('✅ PM DB schema initialized via Service Binding:', migrateData.message);
      } catch (schemaErr) {
        console.error('Failed to initialize PM schema:', schemaErr);
        // Do not fail installation if schema is already there or fails
      }
    }

    // 6. Fire-and-forget: queue deploy job on platform (background)
    // This will trigger the actual deployment of zip to CF Pages
    let jobId: string | null = null;
    try {
      const platformRes = await fetch(`${PLATFORM_API_URL}/api/v1/platform/shops/${shopId}/push-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'app', targetId, version, previousVersion: null })
      });
      const platformData: any = await platformRes.json().catch(() => ({}));
      if (platformRes.ok && platformData.success) {
        jobId = platformData.jobId;
        // Update status to queued
        await db.update(wbInstalledApps).set({ status: 'active' }).where(eq(wbInstalledApps.id, appMetadata.id));
      }
    } catch (platformErr) {
      console.warn('Platform queue warning (non-blocking):', platformErr);
      // Don't fail install if platform is unavailable
      await db.update(wbInstalledApps).set({ status: 'active' }).where(eq(wbInstalledApps.id, appMetadata.id));
    }

    return c.json({
      success: true,
      message: 'App installed successfully',
      workerUrl,
      jobId
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

// Helper: get standardized app metadata
function getAppMetadata(targetId: string, version: string, shopId: string) {
  const safeShopId = shopId.toLowerCase().replace(/[^a-z0-9]/g, '-');
  const projectName = `wb-app-${targetId.toLowerCase().replace(/[^a-z0-9]/g, '-')}-${safeShopId}`;
  const workerUrl = `https://${projectName}.pages.dev`;

  const metadata: Record<string, { name: string; description: string; iconUrl: string; author: string }> = {
    crm: {
      name: 'WebbiOS CRM',
      description: 'Manage customers, orders, products, inventory, reports...',
      iconUrl: 'ShoppingCart',
      author: 'Webbi'
    },
    wiki: {
      name: 'WebbiOS Wiki',
      description: 'Knowledge base and document management with AI RAG',
      iconUrl: 'BookOpen',
      author: 'Webbi'
    },
    pm: {
      name: 'Quản lý Dự án',
      description: 'Project management, tasks, boards, and team collaboration',
      iconUrl: 'Kanban',
      author: 'Webbi'
    }
  };

  const meta = metadata[targetId] || {
    name: `WebbiOS ${targetId.toUpperCase()}`,
    description: `App ${targetId} v${version}`,
    iconUrl: 'Box',
    author: 'Webbi'
  };

  return {
    id: `app_${targetId}`,
    slug: targetId,
    name: meta.name,
    version,
    type: 'app',
    author: meta.author,
    description: meta.description,
    iconUrl: meta.iconUrl,
    workerUrl,
    status: 'installing',
  };
}

// Helper: insert menus for known apps
async function insertAppMenus(db: any, targetId: string) {
  if (targetId === 'crm') {
    const crmMenuId = 'menu_app_crm_root';
    await db.insert(wbMenus).values({
      id: crmMenuId,
      label: 'CRM',
      icon: null,
      path: '',
      appSlug: 'crm',
      position: 5,
      isSystem: false,
      isCategory: true,
      translations: '{"en":"CRM","en-US":"CRM","en-GB":"CRM","vi":"CRM","es":"CRM","fr":"CRM","de":"CRM","id":"CRM","th":"CRM","zh-CN":"CRM","zh-TW":"CRM","ja":"CRM","ko":"CRM"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_orders',
      parentId: crmMenuId,
      label: 'Orders',
      icon: 'ShoppingCart',
      path: '/apps/crm/orders',
      appSlug: 'crm',
      position: 1,
      isSystem: false,
      translations: '{"en":"Orders","en-US":"Orders","en-GB":"Orders","vi":"Đơn hàng","es":"Pedidos","fr":"Commandes","de":"Bestellungen","id":"Pesanan","th":"คำสั่งซื้อ","zh-CN":"订单","zh-TW":"訂單","ja":"注文","ko":"주문"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_customers',
      parentId: crmMenuId,
      label: 'Customers',
      icon: 'Users',
      path: '/apps/crm/customers',
      appSlug: 'crm',
      position: 2,
      isSystem: false,
      translations: '{"en":"Customers","en-US":"Customers","en-GB":"Customers","vi":"Khách hàng","es":"Clientes","fr":"Clients","de":"Kunden","id":"Pelanggan","th":"ลูกค้า","zh-CN":"客户","zh-TW":"客戶","ja":"顧客","ko":"고객"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_reports',
      parentId: crmMenuId,
      label: 'Reports',
      icon: 'BarChart3',
      path: '/apps/crm/reports',
      appSlug: 'crm',
      position: 8,
      isSystem: false,
      translations: '{"en":"Reports","en-US":"Reports","en-GB":"Reports","vi":"Báo cáo","es":"Informes","fr":"Rapports","de":"Berichte","id":"Laporan","th":"รายงาน","zh-CN":"报告","zh-TW":"報告","ja":"レポート","ko":"보고서"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_products',
      parentId: crmMenuId,
      label: 'Products',
      icon: 'Package',
      path: '',
      appSlug: 'crm',
      position: 3,
      isSystem: false,
      translations: '{"en":"Products","en-US":"Products","en-GB":"Products","vi":"Sản phẩm","es":"Productos","fr":"Produits","de":"Produkte","id":"Produk","th":"สินค้า","zh-CN":"产品","zh-TW":"產品","ja":"製品","ko":"製品"}'
    }).onConflictDoNothing();

    // Ensure parent path is empty if previously created with /apps/crm/products
    await db.update(wbMenus).set({ path: '' }).where(eq(wbMenus.id, 'menu_app_crm_products'));

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_products_all',
      parentId: 'menu_app_crm_products',
      label: 'Tất cả sản phẩm',
      icon: 'Package',
      path: '/apps/crm/products',
      appSlug: 'crm',
      position: 1,
      isSystem: false,
      translations: '{"en":"All Products","vi":"Tất cả sản phẩm"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_attributes',
      parentId: 'menu_app_crm_products',
      label: 'Thuộc tính',
      icon: 'Tag',
      path: '/apps/crm/attributes',
      appSlug: 'crm',
      position: 2,
      isSystem: false,
      translations: '{"en":"Attributes","vi":"Thuộc tính"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_product_types',
      parentId: 'menu_app_crm_products',
      label: 'Loại sản phẩm',
      icon: 'Layers',
      path: '/apps/crm/product-types',
      appSlug: 'crm',
      position: 3,
      isSystem: false,
      translations: '{"en":"Product Types","vi":"Loại sản phẩm"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_collections',
      parentId: 'menu_app_crm_products',
      label: 'Nhóm sản phẩm',
      icon: 'FolderKanban',
      path: '/apps/crm/collections',
      appSlug: 'crm',
      position: 4,
      isSystem: false,
      translations: '{"en":"Collections","vi":"Nhóm sản phẩm"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_inventory',
      parentId: crmMenuId,
      label: 'Inventory',
      icon: 'Warehouse',
      path: '/apps/crm/inventory',
      appSlug: 'crm',
      position: 4,
      isSystem: false,
      translations: '{"en":"Inventory","en-US":"Inventory","en-GB":"Inventory","vi":"Kho hàng","es":"Inventario","fr":"Inventaire","de":"Inventar","id":"Inventaris","th":"สินค้าคงคลัง","zh-CN":"库存","zh-TW":"庫存","ja":"在庫","ko":"재고"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_purchase_orders',
      parentId: crmMenuId,
      label: 'Purchase Orders',
      icon: 'ClipboardList',
      path: '/apps/crm/purchase_orders',
      appSlug: 'crm',
      position: 5,
      isSystem: false,
      translations: '{"en":"Purchase Orders","en-US":"Purchase Orders","en-GB":"Purchase Orders","vi":"Nhập hàng","es":"Órdenes de Compra","fr":"Bons de Commande","de":"Bestellungen","id":"Pesanan Pembelian","th":"ใบสั่งซื้อ","zh-CN":"采购订单","zh-TW":"採購訂單","ja":"発注書","ko":"구매 주문"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_suppliers',
      parentId: crmMenuId,
      label: 'Suppliers',
      icon: 'Truck',
      path: '/apps/crm/suppliers',
      appSlug: 'crm',
      position: 6,
      isSystem: false,
      translations: '{"en":"Suppliers","en-US":"Suppliers","en-GB":"Suppliers","vi":"Nhà cung cấp","es":"Proveedores","fr":"Fournisseurs","de":"Lieferanten","id":"Pemasok","th":"ซัพพลายเออร์","zh-CN":"供应商","zh-TW":"供應商","ja":"サプライヤー","ko":"공급업체"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_shops',
      parentId: crmMenuId,
      label: 'Shops',
      icon: 'Store',
      path: '/apps/crm/shops',
      appSlug: 'crm',
      position: 8,
      isSystem: false,
      translations: '{"en":"Stores","vi":"Cửa hàng"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_order_sources',
      parentId: crmMenuId,
      label: 'Order Sources',
      icon: 'Share2',
      path: '/apps/crm/order-sources',
      appSlug: 'crm',
      position: 9,
      isSystem: false,
      translations: '{"en":"Order Sources","vi":"Nguồn đơn hàng"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_vendors',
      parentId: crmMenuId,
      label: 'Vendors',
      icon: 'Store',
      path: '/apps/crm/vendors',
      appSlug: 'crm',
      position: 7,
      isSystem: false,
      translations: '{"en":"Vendors","en-US":"Vendors","en-GB":"Vendors","vi":"Thương hiệu","es":"Marcas","fr":"Marques","de":"Marken","id":"Merek","th":"แบรนด์","zh-CN":"品牌","zh-TW":"品牌","ja":"ブランド","ko":"브랜드"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_crm_settings',
      parentId: crmMenuId,
      label: 'Settings',
      icon: 'Settings',
      path: '/apps/crm/settings',
      appSlug: 'crm',
      position: 10,
      isSystem: false,
      translations: '{"en":"Settings","vi":"Cài đặt"}'
    }).onConflictDoNothing();
  } else if (targetId === 'theme-manager') {
    // Thêm Root menu cho Theme Manager
    const themeMenuId = 'menu_app_theme_manager_root';
    await db.insert(wbMenus).values({
      id: themeMenuId,
      label: 'Theme Manager',
      icon: null,
      path: '',
      appSlug: 'theme-manager',
      position: 6,
      isSystem: false,
      isCategory: true,
      translations: '{"en":"Theme Manager","vi":"Quản lý Giao diện"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_theme_manager_themes',
      parentId: themeMenuId,
      label: 'Themes',
      icon: 'Palette',
      path: '/apps/theme-manager',
      appSlug: 'theme-manager',
      position: 1,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Themes","vi":"Giao diện"}'
    }).onConflictDoNothing();
  } else if (targetId === 'wiki') {
    const wikiMenuId = 'menu_app_wiki_root';
    await db.insert(wbMenus).values({
      id: wikiMenuId,
      label: 'Wiki',
      icon: null,
      path: '',
      appSlug: 'wiki',
      position: 7,
      isSystem: false,
      isCategory: true,
      translations: '{"en":"Wiki","vi":"Wiki"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_wiki_documents',
      parentId: wikiMenuId,
      label: 'Documents',
      icon: 'FileText',
      path: '/apps/wiki/documents',
      appSlug: 'wiki',
      position: 1,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Documents","vi":"Tài liệu"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_wiki_folders',
      parentId: wikiMenuId,
      label: 'Folders',
      icon: 'Folder',
      path: '/apps/wiki/folders',
      appSlug: 'wiki',
      position: 2,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Folders","vi":"Thư mục"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_wiki_settings',
      parentId: wikiMenuId,
      label: 'Settings',
      icon: 'Settings',
      path: '/apps/wiki/settings',
      appSlug: 'wiki',
      position: 3,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Settings","vi":"Cài đặt"}'
    }).onConflictDoNothing();
  } else if (targetId === 'pm') {
    const pmMenuId = 'menu_app_pm_root';
    await db.insert(wbMenus).values({
      id: pmMenuId,
      label: 'Project Management',
      icon: null,
      path: '',
      appSlug: 'pm',
      position: 8,
      isSystem: false,
      isCategory: true,
      translations: '{"en":"Project Management","vi":"Quản lý Dự án"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_pm_boards',
      parentId: pmMenuId,
      label: 'Boards',
      icon: 'Kanban',
      path: '/apps/pm/boards',
      appSlug: 'pm',
      position: 1,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Boards","vi":"Bảng công việc"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_pm_my_tasks',
      parentId: pmMenuId,
      label: 'My Tasks',
      icon: 'CheckSquare',
      path: '/apps/pm/my-tasks',
      appSlug: 'pm',
      position: 2,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"My Tasks","vi":"Công việc của tôi"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_pm_notes',
      parentId: pmMenuId,
      label: 'Notes',
      icon: 'FileText',
      path: '/apps/pm/notes',
      appSlug: 'pm',
      position: 3,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Notes","vi":"Ghi chú"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_pm_chat',
      parentId: pmMenuId,
      label: 'Chat',
      icon: 'MessageSquare',
      path: '/apps/pm/chat',
      appSlug: 'pm',
      position: 4,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Chat","vi":"Trò chuyện"}'
    }).onConflictDoNothing();
  } else if (targetId === 'chatbot') {
    const chatbotMenuId = 'menu_app_chatbot_root';
    await db.insert(wbMenus).values({
      id: chatbotMenuId,
      label: 'AI Chatbot',
      icon: null,
      path: '',
      appSlug: 'chatbot',
      position: 9,
      isSystem: false,
      isCategory: true,
      translations: '{"en":"AI Chatbot","vi":"AI Chatbot"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_chatbot_bots',
      parentId: chatbotMenuId,
      label: 'Bots',
      icon: 'Bot',
      path: '/apps/chatbot/',
      appSlug: 'chatbot',
      position: 1,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Bots","vi":"Quản lý Bots"}'
    }).onConflictDoNothing();

    await db.insert(wbMenus).values({
      id: 'menu_app_chatbot_chat',
      parentId: chatbotMenuId,
      label: 'Chat Hub',
      icon: 'MessageSquareText',
      path: '/apps/chatbot/chat',
      appSlug: 'chatbot',
      position: 2,
      isSystem: false,
      isCategory: false,
      translations: '{"en":"Chat Hub","vi":"Khung Chat"}'
    }).onConflictDoNothing();
  }
}



app.post('/update', async (c) => {
  try {
    const body = await c.req.json();
    const { shopId, version, targetId } = body;

    if (!shopId || !version || !targetId) {
      return c.json({ success: false, error: 'Missing required fields' }, 400);
    }

    const db = getDb(c.env.DB);

    // 1. Verify the new version zip exists in R2 (only for platform instance with central STORAGE binding)
    if (c.env.INSTANCE_TYPE === 'platform' && c.env.STORAGE) {
      const versionNorm = version.startsWith('v') ? version.substring(1) : version;
      const zipKey = `webbios-apps/${targetId}/webbios-app-${targetId}-${versionNorm}.zip`;
      const altZipKey = `webbios-apps/${targetId}/webbios-apps-${targetId}-${versionNorm}.zip`;
      let zipExists = false;
      try {
        const r2Obj = (await c.env.STORAGE.head(zipKey)) || (await c.env.STORAGE.head(altZipKey));
        zipExists = r2Obj !== null;
      } catch {
        zipExists = false;
      }

      if (!zipExists) {
        return c.json({
          success: false,
          error: `Version ${version} of app ${targetId} has not been uploaded to the repository. Expected file: ${zipKey}`
        }, 400);
      }
    }

    // 2. Update the version in installed apps DB immediately
    await db.update(wbInstalledApps)
      .set({ version, status: 'updating' })
      .where(eq(wbInstalledApps.slug, targetId));

    // 2.5 Sync menus
    await db.delete(wbMenus).where(eq(wbMenus.appSlug, targetId));
    await insertAppMenus(db, targetId);

    // 3. Fire-and-forget: queue platform deploy job (background)
    let jobId: string | null = null;
    try {
      const platformRes = await fetch(`${PLATFORM_API_URL}/api/v1/platform/shops/${shopId}/push-update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'app', targetId, version, previousVersion: null })
      });
      const platformData: any = await platformRes.json().catch(() => ({}));
      if (platformRes.ok && platformData.success) {
        jobId = platformData.jobId;
      }
    } catch (platformErr) {
      console.warn('Platform queue warning (non-blocking):', platformErr);
    }

    // 4. Update status to active (update is "applied" to DB; Pages deploy happens in background)
    await db.update(wbInstalledApps).set({ status: 'active' }).where(eq(wbInstalledApps.slug, targetId));

    return c.json({
      success: true,
      message: 'App update applied successfully',
      jobId
    });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

export default app;
