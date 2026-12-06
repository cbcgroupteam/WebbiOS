import { Hono } from 'hono';
import { getDb } from '../../db';
import { sql } from 'drizzle-orm';
import { Env } from '../../bindings';
import { authMiddleware } from '../../middlewares/auth';
import { checkPermission } from '../../middlewares/rbac';

const app = new Hono<{ Bindings: Env }>();

app.use('*', authMiddleware, checkPermission('settings:edit'));

import { wbSettings } from '@webbios/db/src/schema';
import { eq } from 'drizzle-orm';

app.post('/install', async (c) => {
  try {
    const body = await c.req.json();
    const { shopId, version, targetId, type } = body;

    if (!shopId || !version || !targetId || !type) {
      return c.json({ success: false, error: 'Missing required fields' }, 400);
    }

    const db = getDb(c.env.DB);

    // 1. Auto-create Vectorize index if needed
    try {
      const accountIdRecord = await db.select().from(wbSettings).where(eq(wbSettings.key, 'cloudflare.accountId')).limit(1);
      const apiTokenRecord = await db.select().from(wbSettings).where(eq(wbSettings.key, 'cloudflare.apiToken')).limit(1);

      const accountId = accountIdRecord[0]?.value;
      const apiToken = apiTokenRecord[0]?.value;

      if (accountId && apiToken) {
        console.log('[Update] Attempting to auto-create Vectorize index...');
        const vectorizeUrl = `https://api.cloudflare.com/client/v4/accounts/${accountId}/vectorize/v2/indexes`;

        const vectorizeRes = await fetch(vectorizeUrl, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'Authorization': `Bearer ${apiToken}`
          },
          body: JSON.stringify({
            name: 'webbios_rag_data_vectors',
            config: {
              dimensions: 768,
              metric: 'cosine'
            }
          })
        });

        const data: any = await vectorizeRes.json();
        if (vectorizeRes.ok && data.success) {
          console.log('[Update] Successfully created Vectorize index.');
        } else if (data.errors && data.errors[0]?.code === 10014) {
          // Code 10014 usually means index already exists
          console.log('[Update] Vectorize index already exists.');
        } else {
          console.warn('[Update] Failed to create Vectorize index, but continuing update:', data.errors);
        }
      } else {
        console.warn('[Update] Missing Cloudflare credentials. Skipping Vectorize auto-creation.');
      }
    } catch (vectorizeErr) {
      console.error('[Update] Error during Vectorize auto-creation (ignored):', vectorizeErr);
    }

    // 2. Gọi sang Platform Gateway để kích hoạt GitHub Actions
    // Platform Gateway sẽ tự động lấy thông tin credentials từ môi trường
    const platformUrl = `https://platform.webbios.dev/api/v1/platform/shops/${shopId}/push-update`;

    const platformRes = await fetch(platformUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ type, targetId, version })
    });

    if (!platformRes.ok) {
      const errText = await platformRes.text();
      throw new Error(`Platform Gateway Error: ${errText}`);
    }

    const platformData: any = await platformRes.json();

    return c.json({
      success: true,
      message: 'Update job queued successfully. It will take a few minutes to complete.',
      jobId: platformData.jobId
    });

  } catch (err: any) {
    console.error('Update install error:', err);
    return c.json({ success: false, error: err.message }, 500);
  }
});

// API for WebbiPlatform to trigger automatic D1 Database schema updates for customers
app.post('/upgrade-db', async (c) => {
  try {
    const db = getDb(c.env.DB);

    // Upgrade for Webhooks (v1.0.26)
    await db.run(sql`
      CREATE TABLE IF NOT EXISTS \`wb_webhooks\` (
        \`id\` text PRIMARY KEY NOT NULL,
        \`name\` text NOT NULL,
        \`url\` text NOT NULL,
        \`events\` text DEFAULT '[]' NOT NULL,
        \`secret\` text,
        \`status\` text DEFAULT 'active' NOT NULL,
        \`created_at\` text DEFAULT (datetime('now')) NOT NULL,
        \`updated_at\` text DEFAULT (datetime('now')) NOT NULL
      );
    `);

    await db.run(sql`
      CREATE INDEX IF NOT EXISTS \`idx_wb_webhooks_status\` ON \`wb_webhooks\` (\`status\`);
    `);

    // Update Settings Menu (v1.0.26 / 1.0.27)
    // Change old Settings menu to parent menu (empty path)
    await db.run(sql`
      UPDATE \`wb_menus\` 
      SET path = '' 
      WHERE label = 'Cài đặt' AND is_system = 1 AND path = '/settings';
    `);

    // Add child menus (use INSERT OR IGNORE to prevent errors on multiple runs)
    await db.run(sql`
      INSERT OR IGNORE INTO \`wb_menus\` (id, parent_id, label, icon, path, permission_slug, app_slug, position, is_system, translations)
      SELECT 
        'menu_sys_settings', id, 'Hệ thống', NULL, '/settings', 'settings:view', NULL, 1, 1, '{"vi":"Hệ thống","en":"System"}'
      FROM \`wb_menus\` WHERE label = 'Cài đặt' AND is_system = 1;
    `);

    await db.run(sql`
      INSERT OR IGNORE INTO \`wb_menus\` (id, parent_id, label, icon, path, permission_slug, app_slug, position, is_system, translations)
      SELECT 
        'menu_sys_domains', id, 'Tên miền', NULL, '/settings/domains', 'settings:view', NULL, 2, 1, '{"vi":"Tên miền","en":"Domains"}'
      FROM \`wb_menus\` WHERE label = 'Cài đặt' AND is_system = 1;
    `);

    await db.run(sql`
      INSERT OR IGNORE INTO \`wb_menus\` (id, parent_id, label, icon, path, permission_slug, app_slug, position, is_system, translations)
      SELECT 
        'menu_sys_webhooks', id, 'Webhooks', NULL, '/settings/webhooks', 'settings:view', NULL, 3, 1, '{"vi":"Webhooks","en":"Webhooks"}'
      FROM \`wb_menus\` WHERE label = 'Cài đặt' AND is_system = 1;
    `);

    // Upgrade for CRM Tables (shops, order sources, payment methods)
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

    // Seed default rows into D1 if empty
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

    return c.json({ success: true, message: 'Database schema upgraded successfully' });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

export default app;
