import test from 'node:test';
import assert from 'node:assert/strict';
import {
  findActiveAncestorIds,
  isMenuItemRouteActive,
  loadPersistedExpandedMenus,
  normalizeSidebarMenuTree,
  resolveLucideIconName,
  savePersistedExpandedMenus,
} from '../src/utils/sidebar-navigation.ts';

test('resolveLucideIconName normalizes PascalCase, kebab-case, lowercase aliases, and fallback', () => {
  assert.equal(resolveLucideIconName('Home'), 'Home');
  assert.equal(resolveLucideIconName('shopping-bag'), 'ShoppingBag');
  assert.equal(resolveLucideIconName('wrench'), 'Wrench');
  assert.equal(resolveLucideIconName('box'), 'Box');
  assert.equal(resolveLucideIconName('custom_icon_name'), 'CustomIconName');
  assert.equal(resolveLucideIconName(null, 'Package'), 'Package');
  assert.equal(resolveLucideIconName('', 'Package'), 'Package');
});

test('normalizeSidebarMenuTree enforces Dashboard -> App Store -> Apps (alphabetical) -> Storefront -> System -> WebbiOS', () => {
  const input = [
    { id: 'sys_menu_cat_webbios', label: 'WEBBIOS', isCategory: true, zone: 'webbios', children: [{ id: 'sys_menu_updates', label: 'Updates', path: '/webbios/updates' }] },
    { id: 'app_group:repair', label: 'Repair Service', isAppGroup: true, appSlug: 'repair-service', zone: 'applications', children: [{ id: 'r1', label: 'Tickets', path: '/apps/repair-service/tickets' }] },
    { id: 'sys_menu_cat_system', label: 'SYSTEM', isCategory: true, zone: 'system', children: [{ id: 'u1', label: 'Users', path: '/users' }] },
    { id: 'sys_menu_cat_apps', label: 'APP STORE', isCategory: true, children: [{ id: 'sys_menu_apps_installed', label: 'Installed Apps', path: '/apps' }, { id: 'sys_menu_apps_store', label: 'App Store', path: '/apps/store' }] },
    { id: 'app_group:catalog', label: 'Catalog', isAppGroup: true, appSlug: 'catalog', zone: 'applications', children: [{ id: 'c1', label: 'Items', path: '/apps/catalog/items' }] },
    { id: 'sys_menu_cat_storefront', label: 'STOREFRONT', isCategory: true, zone: 'storefront', children: [{ id: 'm1', label: 'Media Library', path: '/media' }] },
    { id: 'sys_menu_dashboard', label: 'Dashboard', path: '/', zone: 'dashboard' },
  ];

  const out = normalizeSidebarMenuTree(input);
  assert.deepEqual(
    out.map((n) => n.id),
    [
      'sys_menu_dashboard',
      'sys_menu_apps_store',
      'app_group:catalog',
      'app_group:repair',
      'sys_menu_cat_storefront',
      'sys_menu_cat_system',
      'sys_menu_cat_webbios',
    ]
  );
});

test('findActiveAncestorIds & isMenuItemRouteActive auto-expand parent group for exact and nested child routes', () => {
  const tree = [
    { id: 'sys_menu_dashboard', label: 'Dashboard', path: '/' },
    {
      id: 'app_group:crm',
      label: 'CRM',
      children: [
        { id: 'crm:customers', label: 'Customers', path: '/apps/crm/customers' },
        { id: 'crm:orders', label: 'Orders', path: '/apps/crm/orders' },
      ],
    },
  ];

  assert.equal(isMenuItemRouteActive('/', '/'), true);
  assert.equal(isMenuItemRouteActive('/', '/apps/crm/customers'), false);
  assert.equal(isMenuItemRouteActive('/apps/crm/customers', '/apps/crm/customers/42'), true);

  assert.deepEqual(findActiveAncestorIds(tree, '/apps/crm/customers/42'), ['app_group:crm']);
  assert.deepEqual(findActiveAncestorIds(tree, '/'), []);
});

test('persisted expanded menus helper round-trips safely via Storage', () => {
  const map = new Map();
  const mockStorage = {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => map.set(k, v),
  };
  savePersistedExpandedMenus(mockStorage, { 'app_group:crm': true, 'app_group:catalog': false });
  assert.deepEqual(loadPersistedExpandedMenus(mockStorage), {
    'app_group:crm': true,
    'app_group:catalog': false,
  });
});
