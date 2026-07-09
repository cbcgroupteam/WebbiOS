import { Hono } from 'hono';
import { getDb } from '../../db';
import { sql } from 'drizzle-orm';
import { Env } from '../../bindings';

const app = new Hono<{ Bindings: Env }>();

app.post('/install', async (c) => {
  try {
    const body = await c.req.json();
    const { shopId, version, targetId, type } = body;

    if (!shopId || !version || !targetId || !type) {
      return c.json({ success: false, error: 'Missing required fields' }, 400);
    }

    // 1. Gọi sang Platform Gateway để kích hoạt GitHub Actions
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

    const platformData = await platformRes.json();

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

    // Future: Add other upgrade scripts here if needed

    return c.json({ success: true, message: 'Database schema upgraded successfully' });
  } catch (err: any) {
    return c.json({ success: false, error: err.message }, 500);
  }
});

export default app;
