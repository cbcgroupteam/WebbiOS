import test from 'node:test';
import assert from 'node:assert/strict';
import { Hono } from 'hono';
import {
  hasAppDeclaredAttribution,
  validateStructuredAppAuditEvent,
} from '../gateway/broker-policy';
import workspaceApp, { classifyWorkspaceActionRisk } from '../routes/admin/workspace';

test('[UNIT] classifyWorkspaceActionRisk fails closed on missing/invalid/ambiguous risk and never infers write_low or GET AI access', () => {
  // Missing risk on mutation -> unspecified, aiExecutionAllowed=false, requiresHumanApproval=true (never write_low)
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'POST' }), {
    risk: 'unspecified',
    aiExecutionAllowed: false,
    requiresHumanApproval: true,
  });

  // Missing risk on GET -> unspecified, aiExecutionAllowed=false (never inferred from GET alone)
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'GET' }), {
    risk: 'unspecified',
    aiExecutionAllowed: false,
    requiresHumanApproval: true,
  });

  // Invalid / ambiguous risk string -> fail closed
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'PATCH', risk: 'low' }), {
    risk: 'unspecified',
    aiExecutionAllowed: false,
    requiresHumanApproval: true,
  });

  // Explicit read_only WITHOUT aiReadable=true -> fail closed for AI execution
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'GET', risk: 'read_only' }), {
    risk: 'read_only',
    aiExecutionAllowed: false,
    requiresHumanApproval: false,
  });

  // Explicit read_only WITH aiReadable=true -> allowed
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'GET', risk: 'read_only', aiReadable: true }), {
    risk: 'read_only',
    aiExecutionAllowed: true,
    requiresHumanApproval: false,
  });

  // Explicit write_consequential -> aiExecutionAllowed=false, requiresHumanApproval=true
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'POST', risk: 'write_consequential' }), {
    risk: 'write_consequential',
    aiExecutionAllowed: false,
    requiresHumanApproval: true,
  });

  // Explicit write_low on mutation -> allowed without mandatory HITL
  assert.deepEqual(classifyWorkspaceActionRisk({ method: 'PATCH', risk: 'write_low' }), {
    risk: 'write_low',
    aiExecutionAllowed: true,
    requiresHumanApproval: false,
  });

  // Contradictory: mutation marked read_only with aiReadable=true MUST fail closed
  for (const m of ['POST', 'PUT', 'PATCH', 'DELETE']) {
    assert.deepEqual(
      classifyWorkspaceActionRisk({ method: m, risk: 'read_only', aiReadable: true }),
      { risk: 'unspecified', aiExecutionAllowed: false, requiresHumanApproval: true },
      `Mutation ${m} marked read_only + aiReadable=true must fail closed`
    );
    assert.deepEqual(
      classifyWorkspaceActionRisk({ method: m, risk: 'read_only' }),
      { risk: 'unspecified', aiExecutionAllowed: false, requiresHumanApproval: true },
      `Mutation ${m} marked read_only must fail closed`
    );
  }

  // Contradictory: GET/HEAD marked write_low or write_consequential MUST fail closed
  for (const m of ['GET', 'HEAD']) {
    for (const r of ['write_low', 'write_consequential']) {
      assert.deepEqual(
        classifyWorkspaceActionRisk({ method: m, risk: r }),
        { risk: 'unspecified', aiExecutionAllowed: false, requiresHumanApproval: true },
        `Safe read ${m} marked ${r} must fail closed`
      );
    }
  }

  // Contradictory/ambiguous: aiReadable supplied on write_low or write_consequential, or non-boolean aiReadable, or unknown method
  const contradictoryCases = [
    { method: 'PATCH', risk: 'write_low', aiReadable: true },
    { method: 'POST', risk: 'write_consequential', aiReadable: false },
    { method: 'GET', risk: 'read_only', aiReadable: 'true' },
    { method: 'GET', risk: 'read_only', aiReadable: 1 },
    { method: 'OPTIONS', risk: 'read_only', aiReadable: true },
    { method: '*', risk: 'read_only', aiReadable: true },
  ];
  for (const tc of contradictoryCases) {
    assert.deepEqual(
      classifyWorkspaceActionRisk(tc),
      { risk: 'unspecified', aiExecutionAllowed: false, requiresHumanApproval: true },
      `Contradictory/ambiguous case must fail closed: ${JSON.stringify(tc)}`
    );
  }
});

test('[UNIT] core.audit.v1 validates optional AI/approval attribution, generic lifecycle enums, backward compatibility & rejects spoofed metadata', () => {
  const encode = (obj: unknown) => new TextEncoder().encode(JSON.stringify(obj));

  // 1. Backward compatible legacy payload (no new attribution fields)
  const legacy = validateStructuredAppAuditEvent({
    bodyBytes: encode({
      action: 'record.created',
      resourceType: 'record',
      resourceId: 'rec_001',
      metadata: { outcome: 'success', reasonCode: 'CREATED', httpStatus: 201 },
    }),
    callerSlug: 'crm',
  });
  assert.equal(legacy.ok, true);
  if (legacy.ok) {
    assert.equal(hasAppDeclaredAttribution(legacy.event.metadata), false);
  }

  // 2. Valid AI-assisted publish attribution with generic lifecycle action
  const validSha = 'a'.repeat(64);
  const validPublish = validateStructuredAppAuditEvent({
    bodyBytes: encode({
      action: 'record.published',
      resourceType: 'document',
      resourceId: 'art_123',
      metadata: {
        outcome: 'success',
        reasonCode: 'OK',
        ai_assisted: true,
        agent_service_slug: 'ai-services',
        approval_revision_id: 'rev_002',
        approval_content_sha256: validSha,
      },
    }),
    callerSlug: 'ai-content',
  });
  assert.equal(validPublish.ok, true);
  if (validPublish.ok) {
    assert.equal(validPublish.event.storedAction, 'app_event:record.published');
    assert.equal(validPublish.event.storedResourceType, 'app:ai-content:document');
    assert.equal(hasAppDeclaredAttribution(validPublish.event.metadata), true);
  }

  // 3. Valid withdrawn + STALE_REVISION / PRECONDITION_FAILED reason codes
  for (const rc of ['STALE_REVISION', 'PRECONDITION_FAILED']) {
    const res = validateStructuredAppAuditEvent({
      bodyBytes: encode({
        action: 'record.withdrawn',
        resourceType: 'document',
        resourceId: 'art_123',
        metadata: { outcome: 'denied', reasonCode: rc, httpStatus: rc === 'STALE_REVISION' ? 409 : 412 },
      }),
      callerSlug: 'ai-content',
    });
    assert.equal(res.ok, true, `Expected ${rc} to be accepted`);
  }

  // 4. Reject agent_service_slug when ai_assisted is absent or false
  const missingFlag = validateStructuredAppAuditEvent({
    bodyBytes: encode({
      action: 'record.updated',
      resourceType: 'document',
      metadata: { agent_service_slug: 'ai-services' },
    }),
    callerSlug: 'ai-content',
  });
  assert.equal(missingFlag.ok, false);
  if (!missingFlag.ok) assert.equal(missingFlag.status, 400);

  // 5. Reject malformed SHA-256, uppercase slug, credential-prefixed revision ID, and spoofed/nested fields
  const badPayloads = [
    { action: 'record.published', resourceType: 'document', metadata: { approval_content_sha256: 'A'.repeat(64) } },
    { action: 'record.published', resourceType: 'document', metadata: { approval_content_sha256: 'not-a-sha' } },
    { action: 'record.published', resourceType: 'document', metadata: { ai_assisted: true, agent_service_slug: 'AI_SERVICES' } },
    { action: 'record.published', resourceType: 'document', metadata: { approval_revision_id: 'wb_sk_secret123' } },
    { action: 'record.published', resourceType: 'document', metadata: { approval_revision_id: 'rev with spaces' } },
    { action: 'record.published', resourceType: 'document', metadata: { user_id: 'spoofed-owner' } },
    { action: 'record.published', resourceType: 'document', metadata: { nested: { a: 1 } } },
  ];
  for (const p of badPayloads) {
    const r = validateStructuredAppAuditEvent({ bodyBytes: encode(p), callerSlug: 'ai-content' });
    assert.equal(r.ok, false, `Expected malformed payload to fail closed: ${JSON.stringify(p)}`);
    if (!r.ok) assert.equal(r.status, 400);
  }
});

// Minimal mock D1 for route-level capability discovery isolation tests
function createMockDb(opts: {
  user?: { user_id: string; user_status: string; role_id: string | null; role_slug: string | null } | null;
  rolePerms?: string[];
  userPerms?: string[];
  installations?: Array<Record<string, unknown>>;
}) {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          return {
            async first() {
              if (sql.includes('FROM wb_users')) return opts.user ?? null;
              return null;
            },
            async all() {
              if (sql.includes('FROM wb_role_permissions')) {
                return { results: (opts.rolePerms ?? []).map((slug) => ({ slug })) };
              }
              if (sql.includes('FROM wb_user_permissions')) {
                return { results: (opts.userPerms ?? []).map((slug) => ({ slug })) };
              }
              if (sql.includes('FROM wb_local_installations')) {
                assert.ok(
                  sql.includes("h.status = 'provisioned'"),
                  'SQL must filter wb_provisioned_hosts by status = provisioned'
                );
                const instanceId = args[0];
                const filtered = (opts.installations ?? []).filter(
                  (r) =>
                    r.status === 'active' &&
                    (r.host_status === 'provisioned' || r._bypassSqlFilter === true) &&
                    r.host_instance_id === instanceId
                );
                return { results: filtered };
              }
              return { results: [] };
            },
          };
        },
      };
    },
  };
}

function mountWorkspaceWithPrincipal(principal: Record<string, unknown> | null) {
  const app = new Hono<any>();
  app.use('*', async (c, next) => {
    if (principal) c.set('user', principal);
    await next();
  });
  // Mount the /capabilities route handler directly behind our test auth context
  const handler = workspaceApp.routes.find((r) => r.method === 'GET' && r.path === '/capabilities')?.handler;
  assert.ok(handler, 'GET /capabilities handler must exist');
  app.get('/v1/admin/workspace/capabilities', handler as any);
  return app;
}

test('[INTEGRATED-API] GET /v1/admin/workspace/capabilities enforces human session, least-privilege RBAC, active/inSync, risk fail-closed & cross-instance isolation', async () => {
  const aiContentManifest = JSON.stringify({
    identity: { slug: 'ai-content', name: 'AI Content' },
    frontend: { mode: 'single-bundle-sri', entryAssetPath: 'frontend/remoteEntry.js', publicEntryPath: '/_mfe/remoteEntry.js', contractVersion: '1.0.0' },
    permissions: [
      { slug: 'ai-content.articles.read' },
      { slug: 'ai-content.articles.write' },
      { slug: 'ai-content.articles.publish' },
    ],
    backend: {
      routes: {
        admin: [
          { method: 'GET', path: '/v1/articles/:id', requiredScopes: ['ai-content.articles.read'], risk: 'read_only' },
          { method: 'PATCH', path: '/v1/articles/:id', requiredScopes: ['ai-content.articles.write'] }, // absent risk -> fail closed
          { method: 'POST', path: '/v1/articles/:id/deceptive', requiredScopes: ['ai-content.articles.write'], risk: 'read_only', aiReadable: true }, // contradictory mutation -> fail closed
          { method: 'POST', path: '/v1/articles/:id/publish', requiredScopes: ['ai-content.articles.publish'], risk: 'write_consequential' },
        ],
      },
    },
  });

  const installations = [
    // Active in-sync app on inst_A with real wb_provisioned_hosts status='provisioned'
    {
      slug: 'ai-content',
      status: 'active',
      desired_version: '1.0.0',
      observed_version: '1.0.0',
      desired_digest: 'd1',
      observed_digest: 'd1',
      manifest_json: aiContentManifest,
      host_instance_id: 'inst_A',
      host_status: 'provisioned',
    },
    // Revoked host on inst_A -> excluded
    {
      slug: 'revoked-host-app',
      status: 'active',
      desired_version: '1.0.0',
      observed_version: '1.0.0',
      desired_digest: 'd1b',
      observed_digest: 'd1b',
      manifest_json: aiContentManifest,
      host_instance_id: 'inst_A',
      host_status: 'revoked',
      _bypassSqlFilter: true, // Also verifies post-query row.host_status === 'provisioned' guard
    },
    // Stale installation (observed_digest !== desired_digest) -> excluded
    {
      slug: 'stale-app',
      status: 'active',
      desired_version: '1.0.1',
      observed_version: '1.0.0',
      desired_digest: 'd_new',
      observed_digest: 'd_old',
      manifest_json: aiContentManifest,
      host_instance_id: 'inst_A',
      host_status: 'provisioned',
    },
    // Disabled app on inst_A -> excluded
    {
      slug: 'disabled-app',
      status: 'disabled',
      desired_version: '1.0.0',
      observed_version: '1.0.0',
      desired_digest: 'd2',
      observed_digest: 'd2',
      manifest_json: aiContentManifest,
      host_instance_id: 'inst_A',
      host_status: 'provisioned',
    },
    // Cross-instance app on inst_B -> excluded
    {
      slug: 'other-tenant-app',
      status: 'active',
      desired_version: '1.0.0',
      observed_version: '1.0.0',
      desired_digest: 'd3',
      observed_digest: 'd3',
      manifest_json: aiContentManifest,
      host_instance_id: 'inst_B',
      host_status: 'provisioned',
    },
  ];

  // 1. API key denied fail-closed (403)
  const apiKeyApp = mountWorkspaceWithPrincipal({ sub: 'u1', type: 'api_key' });
  const rApiKey = await apiKeyApp.fetch(new Request('https://api.example.com/v1/admin/workspace/capabilities'), {
    CORE_INSTANCE_ID: 'inst_A',
    DB: createMockDb({}),
  });
  assert.equal(rApiKey.status, 403);

  // 2. Inactive user denied fail-closed (401)
  const humanApp = mountWorkspaceWithPrincipal({ sub: 'u_editor', sid: 's1' });
  const rInactive = await humanApp.fetch(new Request('https://api.example.com/v1/admin/workspace/capabilities'), {
    CORE_INSTANCE_ID: 'inst_A',
    DB: createMockDb({ user: { user_id: 'u_editor', user_status: 'suspended', role_id: 'r1', role_slug: 'editor' } }),
  });
  assert.equal(rInactive.status, 401);

  // 3. Least-privilege editor (no apps:view, no publish scope) sees ONLY read + write actions on inst_A
  const rEditor = await humanApp.fetch(new Request('https://api.example.com/v1/admin/workspace/capabilities'), {
    CORE_INSTANCE_ID: 'inst_A',
    DB: createMockDb({
      user: { user_id: 'u_editor', user_status: 'active', role_id: 'r1', role_slug: 'editor' },
      rolePerms: ['ai-content.articles.read', 'ai-content.articles.write'],
      installations,
    }),
  });
  assert.equal(rEditor.status, 200);
  const body = (await rEditor.json()) as any;
  assert.equal(body.success, true);
  assert.equal(body.data.instanceId, 'inst_A');
  assert.equal(body.data.advisoryOnly, true);
  assert.equal(body.data.executionAuthRecheckRequired, true);
  assert.equal(body.data.aiServicesAvailable, false);
  assert.equal(body.data.apps.length, 1);
  assert.equal(body.data.apps[0].slug, 'ai-content');
  assert.equal(body.data.apps[0].actions.length, 3);
  // GET with read_only (no aiReadable) -> aiExecutionAllowed=false
  assert.equal(body.data.apps[0].actions[0].risk, 'read_only');
  assert.equal(body.data.apps[0].actions[0].aiExecutionAllowed, false);
  // PATCH with absent risk -> unspecified, aiExecutionAllowed=false, requiresHumanApproval=true
  assert.equal(body.data.apps[0].actions[1].risk, 'unspecified');
  assert.equal(body.data.apps[0].actions[1].aiExecutionAllowed, false);
  assert.equal(body.data.apps[0].actions[1].requiresHumanApproval, true);
  // Contradictory POST marked read_only + aiReadable=true -> fail closed unspecified, aiExecutionAllowed=false, requiresHumanApproval=true
  assert.equal(body.data.apps[0].actions[2].risk, 'unspecified');
  assert.equal(body.data.apps[0].actions[2].aiExecutionAllowed, false);
  assert.equal(body.data.apps[0].actions[2].requiresHumanApproval, true);

  // 4. Revoked permission -> returns empty apps array
  const rRevoked = await humanApp.fetch(new Request('https://api.example.com/v1/admin/workspace/capabilities'), {
    CORE_INSTANCE_ID: 'inst_A',
    DB: createMockDb({
      user: { user_id: 'u_editor', user_status: 'active', role_id: 'r1', role_slug: 'editor' },
      rolePerms: [],
      installations,
    }),
  });
  assert.equal(rRevoked.status, 200);
  const revokedBody = (await rRevoked.json()) as any;
  assert.deepEqual(revokedBody.data.apps, []);
});

test('WP-69-04A (EX-69-CORE-02): extractVerifiedWorkspaceTextHandoff validates optional manifest declaration fail-closed', async () => {
  const { extractVerifiedWorkspaceTextHandoff } = await import('../routes/admin/workspace');
  const declared = new Set(['sample-app.items.read', 'sample-app.items.write']);
  const baseManifest = {
    workspace: {
      textHandoff: {
        enabled: true,
        subPath: '/items/new',
        requiredPermission: 'sample-app.items.write',
        maxChars: 40000,
      },
    },
  };

  // Valid single-bundle MFE + caller holds requiredPermission
  assert.deepEqual(
    extractVerifiedWorkspaceTextHandoff({
      manifest: baseManifest,
      hasSingleBundleMfe: true,
      declaredPermissions: declared,
      callerPermissions: new Set(['sample-app.items.write']),
      isOwner: false,
    }),
    { enabled: true, subPath: '/items/new', requiredPermission: 'sample-app.items.write', maxChars: 40000 }
  );

  // Missing permission -> null
  assert.equal(
    extractVerifiedWorkspaceTextHandoff({
      manifest: baseManifest,
      hasSingleBundleMfe: true,
      declaredPermissions: declared,
      callerPermissions: new Set(['sample-app.items.read']),
      isOwner: false,
    }),
    null
  );

  // Headless app (no single-bundle MFE) -> null
  assert.equal(
    extractVerifiedWorkspaceTextHandoff({
      manifest: baseManifest,
      hasSingleBundleMfe: false,
      declaredPermissions: declared,
      callerPermissions: new Set(),
      isOwner: true,
    }),
    null
  );

  // Missing declaration -> null
  assert.equal(
    extractVerifiedWorkspaceTextHandoff({
      manifest: {},
      hasSingleBundleMfe: true,
      declaredPermissions: declared,
      callerPermissions: new Set(),
      isOwner: true,
    }),
    null
  );

  // Unsafe subPath (traversal, query string, or protocol) -> null
  for (const badPath of ['../evil', '/items?x=1', '/items#frag', 'items/new', '//evil.example']) {
    assert.equal(
      extractVerifiedWorkspaceTextHandoff({
        manifest: {
          workspace: {
            textHandoff: {
              enabled: true,
              subPath: badPath,
              requiredPermission: 'sample-app.items.write',
            },
          },
        },
        hasSingleBundleMfe: true,
        declaredPermissions: declared,
        callerPermissions: new Set(),
        isOwner: true,
      }),
      null,
      `Expected unsafe subPath "${badPath}" to fail closed`
    );
  }

  // Undeclared permission or invalid maxChars -> null
  assert.equal(
    extractVerifiedWorkspaceTextHandoff({
      manifest: {
        workspace: {
          textHandoff: {
            enabled: true,
            subPath: '/items/new',
            requiredPermission: 'other-app.items.write',
          },
        },
      },
      hasSingleBundleMfe: true,
      declaredPermissions: declared,
      callerPermissions: new Set(),
      isOwner: true,
    }),
    null
  );

  assert.equal(
    extractVerifiedWorkspaceTextHandoff({
      manifest: {
        workspace: {
          textHandoff: {
            enabled: true,
            subPath: '/items/new',
            requiredPermission: 'sample-app.items.write',
            maxChars: 500_000,
          },
        },
      },
      hasSingleBundleMfe: true,
      declaredPermissions: declared,
      callerPermissions: new Set(),
      isOwner: true,
    }),
    null
  );
});
