import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCanonicalNavigationTree,
  isReservedCoreNavigationPath,
  type InstalledAppNavMetadata,
  type RawMenuRecord,
} from '../foundation/navigation-builder';
import { CORE_SYSTEM_MENUS } from '../foundation/system-menus';

function systemMenusAsRaw(): RawMenuRecord[] {
  return CORE_SYSTEM_MENUS.map((m) => ({
    id: m.id,
    label: m.labelEn,
    icon: m.icon,
    path: m.path,
    parentId: m.parentId,
    permissionSlug: m.permissionSlug,
    appSlug: null,
    position: m.position,
    isVisible: 1,
    isSystem: 1,
    isCategory: m.isCategory,
    translations: JSON.stringify({ en: m.labelEn, vi: m.labelVi }),
  }));
}

test('WB-47-UX-01 Addendum: enforces canonical zone order (Dashboard -> App Store -> Apps -> Storefront -> System -> WebbiOS) regardless of app installation order', () => {
  const sysRows = systemMenusAsRaw();
  // Simulate apps installed in reverse order (Repair Service -> CRM -> Catalog) with legacy position=0
  const appRows: RawMenuRecord[] = [
    { id: 'repair-service:home', label: 'Repair Service', icon: 'wrench', path: '/apps/repair-service', appSlug: 'repair-service', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Repair Service', vi: 'Dịch vụ sửa chữa' } },
    { id: 'repair-service:requests', label: 'Service Requests', icon: 'clipboard-list', path: '/apps/repair-service/requests', appSlug: 'repair-service', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Service Requests', vi: 'Yêu cầu dịch vụ' } },
    { id: 'repair-service:tickets', label: 'Repair Tickets', icon: 'ticket', path: '/apps/repair-service/tickets', appSlug: 'repair-service', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Repair Tickets', vi: 'Phiếu sửa chữa' } },
    { id: 'crm:home', label: 'CRM', icon: 'users', path: '/apps/crm', appSlug: 'crm', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'CRM', vi: 'CRM' } },
    { id: 'crm:customers', label: 'Customers', icon: 'user', path: '/apps/crm/customers', appSlug: 'crm', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Customers', vi: 'Khách hàng' } },
    { id: 'crm:orders', label: 'Orders', icon: 'shopping-cart', path: '/apps/crm/orders', appSlug: 'crm', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Orders', vi: 'Đơn hàng' } },
    { id: 'catalog:home', label: 'Catalog', icon: 'shopping-bag', path: '/apps/catalog', appSlug: 'catalog', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Catalog', vi: 'Danh mục' } },
    { id: 'catalog:items', label: 'Service Items', icon: 'layers', path: '/apps/catalog/items', appSlug: 'catalog', position: 0, isVisible: 1, isSystem: 0, translations: { en: 'Service Items', vi: 'Sản phẩm & Dịch vụ' } },
  ];

  const installations: InstalledAppNavMetadata[] = [
    { slug: 'repair-service', status: 'active', displayName: 'WebbiOS Repair Service' },
    { slug: 'crm', status: 'active', displayName: 'WebbiOS AI CRM' },
    { slug: 'catalog', status: 'active', displayName: 'WebbiOS AI Catalog' },
  ];

  const tree = buildCanonicalNavigationTree({
    menus: [...appRows, ...sysRows],
    installations,
  });

  // Top-level zone order check
  assert.deepEqual(
    tree.map((n) => n.id),
    [
      'sys_menu_dashboard',
      'sys_menu_apps_store',
      'app_group:catalog',
      'app_group:crm',
      'app_group:repair-service',
      'sys_menu_cat_storefront',
      'sys_menu_cat_system',
      'sys_menu_cat_webbios',
    ]
  );

  // Dashboard & App Store are standalone top-level items (no APP STORE category)
  assert.equal(tree[0].isCategory, false);
  assert.equal(tree[0].path, '/');
  assert.equal(tree[1].isCategory, false);
  assert.equal(tree[1].path, '/apps/store');
  assert.equal(tree[1].label, 'App Store');

  // Dynamic app groups have icons and nested children
  const crmGroup = tree.find((n) => n.id === 'app_group:crm')!;
  assert.equal(crmGroup.isAppGroup, true);
  assert.equal(crmGroup.icon, 'users');
  assert.deepEqual(crmGroup.children.map((c) => c.path), ['/apps/crm/customers', '/apps/crm/orders']);

  const repairGroup = tree.find((n) => n.id === 'app_group:repair-service')!;
  assert.equal(repairGroup.icon, 'wrench');
  assert.deepEqual(repairGroup.children.map((c) => c.path), ['/apps/repair-service/requests', '/apps/repair-service/tickets']);

  // Storefront & Media Library preserved before System and WebbiOS
  const storefront = tree.find((n) => n.id === 'sys_menu_cat_storefront')!;
  assert.deepEqual(storefront.children.map((c) => c.path), ['/media']);
});

test('WB-47-UX-01 Addendum: unwraps legacy APP STORE category, strips Installed Apps, and normalizes Apps Store label', () => {
  const legacyRows: RawMenuRecord[] = [
    { id: 'sys_menu_dashboard', label: 'Dashboard', icon: 'Home', path: '/', isSystem: 1, isCategory: 0, position: 1 },
    { id: 'sys_menu_cat_apps', label: 'APP STORE', icon: null, path: '', isSystem: 1, isCategory: 1, position: 5 },
    { id: 'sys_menu_apps_installed', label: 'Installed Apps', icon: 'Box', path: '/apps', parentId: 'sys_menu_cat_apps', isSystem: 1, isCategory: 0, position: 1 },
    { id: 'sys_menu_apps_store', label: 'Apps Store', icon: 'Grid', path: '/apps/store', parentId: 'sys_menu_cat_apps', isSystem: 1, isCategory: 0, position: 2, translations: { en: 'Apps Store', vi: 'Kho ứng dụng' } },
    { id: 'sys_menu_cat_system', label: 'SYSTEM', icon: null, path: '', isSystem: 1, isCategory: 1, position: 10 },
    { id: 'sys_menu_users', label: 'Users', icon: 'Users', path: '/users', parentId: 'sys_menu_cat_system', isSystem: 1, isCategory: 0, position: 1 },
    { id: 'sys_menu_cat_webbios', label: 'WEBBIOS', icon: null, path: '', isSystem: 1, isCategory: 1, position: 20 },
    { id: 'sys_menu_updates', label: 'Updates', icon: 'RefreshCw', path: '/webbios/updates', parentId: 'sys_menu_cat_webbios', isSystem: 1, isCategory: 0, position: 1 },
  ];

  const tree = buildCanonicalNavigationTree({ menus: legacyRows });
  assert.deepEqual(
    tree.map((n) => n.id),
    ['sys_menu_dashboard', 'sys_menu_apps_store', 'sys_menu_cat_system', 'sys_menu_cat_webbios']
  );
  assert.equal(tree[1].label, 'App Store');
  assert.equal(tree[1].translations.en, 'App Store');
  assert.equal(tree.some((n) => n.id === 'sys_menu_cat_apps' || n.id === 'sys_menu_apps_installed'), false);
});

test('WB-47-UX-01 Addendum: lifecycle transitions hide disabled/uninstalled/failed apps, deduplicate on update, and block reserved Core path injection', () => {
  const sysRows = systemMenusAsRaw();
  const appRows: RawMenuRecord[] = [
    // Active future dynamic app (no Core hardcoding!)
    { id: 'inventory:home', label: 'Inventory', icon: 'box', path: '/apps/inventory', appSlug: 'inventory', position: 1, isVisible: 1, isSystem: 0 },
    { id: 'inventory:stock', label: 'Stock Ledger', icon: 'layers', path: '/apps/inventory/stock', appSlug: 'inventory', position: 2, isVisible: 1, isSystem: 0 },
    // Duplicate path for same app -> must be deduplicated
    { id: 'inventory:stock-dup', label: 'Stock Ledger Dup', icon: 'layers', path: '/apps/inventory/stock', appSlug: 'inventory', position: 3, isVisible: 1, isSystem: 0 },
    // Rogue app entry attempting to hijack reserved Core paths -> must be rejected fail-closed
    { id: 'inventory:hijack-root', label: 'Fake Dash', icon: 'home', path: '/', appSlug: 'inventory', position: 4, isVisible: 1, isSystem: 0 },
    { id: 'inventory:hijack-store', label: 'Fake Store', icon: 'grid', path: '/apps/store', appSlug: 'inventory', position: 5, isVisible: 1, isSystem: 0 },
    { id: 'inventory:hijack-sys', label: 'Fake System', icon: 'lock', path: '/system/roles', appSlug: 'inventory', position: 6, isVisible: 1, isSystem: 0 },
    // Disabled app -> must be hidden
    { id: 'crm:customers', label: 'Customers', icon: 'users', path: '/apps/crm/customers', appSlug: 'crm', position: 1, isVisible: 1, isSystem: 0 },
    // Failed / recovery_required app -> must be hidden
    { id: 'broken:home', label: 'Broken', icon: 'box', path: '/apps/broken', appSlug: 'broken', position: 1, isVisible: 1, isSystem: 0 },
    // Uninstalled app (missing from active installations) -> must be hidden
    { id: 'ghost:home', label: 'Ghost', icon: 'box', path: '/apps/ghost', appSlug: 'ghost', position: 1, isVisible: 1, isSystem: 0 },
  ];

  const installations: InstalledAppNavMetadata[] = [
    { slug: 'inventory', status: 'active', displayName: 'WebbiOS Inventory' },
    { slug: 'crm', status: 'disabled', displayName: 'WebbiOS AI CRM' },
    { slug: 'broken', status: 'recovery_required', displayName: 'Broken App' },
  ];

  const tree = buildCanonicalNavigationTree({ menus: [...sysRows, ...appRows], installations });
  const appGroups = tree.filter((n) => n.zone === 'applications');
  assert.deepEqual(appGroups.map((g) => g.appSlug), ['inventory']);
  assert.deepEqual(appGroups[0].children.map((c) => c.path), ['/apps/inventory/stock']);

  assert.equal(isReservedCoreNavigationPath('/'), true);
  assert.equal(isReservedCoreNavigationPath('/apps/store'), true);
  assert.equal(isReservedCoreNavigationPath('/system/menus'), true);
  assert.equal(isReservedCoreNavigationPath('/webbios/updates'), true);
  assert.equal(isReservedCoreNavigationPath('/apps/inventory/stock'), false);
});
