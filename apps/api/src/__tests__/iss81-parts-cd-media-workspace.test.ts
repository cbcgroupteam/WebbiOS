import test from 'node:test';
import assert from 'node:assert/strict';
import { extractVerifiedWorkspaceImageReceiver } from '../routes/admin/workspace.ts';

test('Core workspace.imageReceiver validates fail-closed with zero hardcoded App names', () => {
  const validManifest = {
    workspace: {
      imageReceiver: {
        enabled: true,
        routeTemplate: '/v1/items/:id/cover',
        requiredPermission: 'demo.items.write',
        label: { vi: 'Dùng làm ảnh đại diện', en: 'Use as cover' },
      },
    },
  };
  const declaredPermissions = new Set(['demo.items.write']);
  const declaredAdminRoutes = [{ method: 'POST', path: '/v1/items/:id/cover' }];

  // Valid with permission
  const ok = extractVerifiedWorkspaceImageReceiver({
    manifest: validManifest,
    declaredPermissions,
    declaredAdminRoutes,
    callerPermissions: new Set(['demo.items.write']),
    isOwner: false,
  });
  assert.deepEqual(ok, {
    enabled: true,
    routeTemplate: '/v1/items/:id/cover',
    requiredPermission: 'demo.items.write',
    label: { vi: 'Dùng làm ảnh đại diện', en: 'Use as cover' },
  });

  // Missing caller permission -> null
  assert.equal(
    extractVerifiedWorkspaceImageReceiver({
      manifest: validManifest,
      declaredPermissions,
      declaredAdminRoutes,
      callerPermissions: new Set(),
      isOwner: false,
    }),
    null
  );

  // Route not declared in admin routes -> null
  assert.equal(
    extractVerifiedWorkspaceImageReceiver({
      manifest: validManifest,
      declaredPermissions,
      declaredAdminRoutes: [],
      callerPermissions: new Set(['demo.items.write']),
      isOwner: true,
    }),
    null
  );

  // Missing :id in routeTemplate -> null
  assert.equal(
    extractVerifiedWorkspaceImageReceiver({
      manifest: {
        workspace: {
          imageReceiver: {
            enabled: true,
            routeTemplate: '/v1/items/cover',
            requiredPermission: 'demo.items.write',
            label: { vi: 'Dùng', en: 'Use' },
          },
        },
      },
      declaredPermissions,
      declaredAdminRoutes: [{ method: 'POST', path: '/v1/items/cover' }],
      callerPermissions: new Set(['demo.items.write']),
      isOwner: true,
    }),
    null
  );
});
