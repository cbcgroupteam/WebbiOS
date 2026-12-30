/**
 * Directive 2B Stage 1 — Workspace `sourceLinks` Manifest Validation Tests (EX-73-CORE-01 / B3).
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { extractVerifiedWorkspaceSourceLinks } from '../routes/admin/workspace.ts';

const VALID_MANIFEST = {
  identity: { slug: 'sample-editor', name: 'Sample Editor' },
  frontend: { mode: 'single-bundle-sri' },
  workspace: {
    sourceLinks: {
      enabled: true,
      listRoute: '/v1/source-links',
      openSubPathTemplate: '/articles/:id',
      requiredPermission: 'sample-editor.items.read',
    },
  },
};

test('[B3-API] extractVerifiedWorkspaceSourceLinks accepts valid safe declaration when caller holds permission', () => {
  const res = extractVerifiedWorkspaceSourceLinks({
    manifest: VALID_MANIFEST,
    hasSingleBundleMfe: true,
    declaredPermissions: new Set(['sample-editor.items.read']),
    callerPermissions: new Set(['sample-editor.items.read']),
    isOwner: false,
  });
  assert.deepEqual(res, {
    enabled: true,
    listRoute: '/v1/source-links',
    openSubPathTemplate: '/articles/:id',
    requiredPermission: 'sample-editor.items.read',
  });
});

test('[B3-API] extractVerifiedWorkspaceSourceLinks fails closed on missing permission, unsafe route, or missing :id', () => {
  // Missing caller permission
  assert.equal(
    extractVerifiedWorkspaceSourceLinks({
      manifest: VALID_MANIFEST,
      hasSingleBundleMfe: true,
      declaredPermissions: new Set(['sample-editor.items.read']),
      callerPermissions: new Set([]),
      isOwner: false,
    }),
    null
  );

  // Path traversal in listRoute
  assert.equal(
    extractVerifiedWorkspaceSourceLinks({
      manifest: {
        ...VALID_MANIFEST,
        workspace: { sourceLinks: { ...VALID_MANIFEST.workspace.sourceLinks, listRoute: '/v1/../secret' } },
      },
      hasSingleBundleMfe: true,
      declaredPermissions: new Set(['sample-editor.items.read']),
      callerPermissions: new Set(['sample-editor.items.read']),
      isOwner: true,
    }),
    null
  );

  // Missing :id placeholder in openSubPathTemplate
  assert.equal(
    extractVerifiedWorkspaceSourceLinks({
      manifest: {
        ...VALID_MANIFEST,
        workspace: { sourceLinks: { ...VALID_MANIFEST.workspace.sourceLinks, openSubPathTemplate: '/articles/static' } },
      },
      hasSingleBundleMfe: true,
      declaredPermissions: new Set(['sample-editor.items.read']),
      callerPermissions: new Set(['sample-editor.items.read']),
      isOwner: true,
    }),
    null
  );

  // Undeclared permission
  assert.equal(
    extractVerifiedWorkspaceSourceLinks({
      manifest: VALID_MANIFEST,
      hasSingleBundleMfe: true,
      declaredPermissions: new Set(['other.perm']),
      callerPermissions: new Set(['sample-editor.items.read']),
      isOwner: true,
    }),
    null
  );
});
