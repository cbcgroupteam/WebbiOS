import { Hono } from 'hono'
import { sign } from 'hono/jwt'
import { getDb } from '../../db'
import { wbUsers, wbSessions, wbRoles, wbRolePermissions, wbUserPermissions, wbPermissions } from '@webbios/db/src/schema'
import { eq, lt } from 'drizzle-orm'
import { verifyPassword, generateToken } from '../../utils/crypto'
import { ulid } from 'ulid'
import { authMiddleware } from '../../middlewares/auth'
import { createBodyLimitMiddleware } from '../../middlewares/body-limit'

type Bindings = {
  DB: D1Database
  JWT_SECRET: string
}

const authApp = new Hono<{ Bindings: Bindings }>()

const NO_STORE_AUTH_HEADERS = {
  'Cache-Control': 'private, no-store',
  Pragma: 'no-cache',
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
} as const

authApp.post('/login', async (c) => {
  let body: any
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Malformed JSON body' }, 400, NO_STORE_AUTH_HEADERS)
  }
  const email = typeof body?.email === 'string' ? body.email : ''
  const password = typeof body?.password === 'string' ? body.password : ''

  if (!email || !password) {
    return c.json({ error: 'Email and password are required' }, 400, NO_STORE_AUTH_HEADERS)
  }

  const db = getDb(c.env.DB)

  // 1. Find user by email
  const userRecords = await db.select({
    id: wbUsers.id,
    email: wbUsers.email,
    passwordHash: wbUsers.passwordHash,
    firstName: wbUsers.firstName,
    lastName: wbUsers.lastName,
    avatarUrl: wbUsers.avatarUrl,
    status: wbUsers.status,
    roleId: wbUsers.roleId,
    roleSlug: wbRoles.slug,
    roleName: wbRoles.name
  })
  .from(wbUsers)
  .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
  .where(eq(wbUsers.email, email))
  .limit(1)

  const user = userRecords[0]

  if (!user) {
    return c.json({ error: 'Invalid email or password' }, 401, NO_STORE_AUTH_HEADERS)
  }

  if (user.status !== 'active') {
    return c.json({ error: 'Account is deactivated' }, 403, NO_STORE_AUTH_HEADERS)
  }

  // 2. Verify password (snapshot passwordHash before async verification to block stale-credential race with /change-password)
  const verifiedPasswordHash = user.passwordHash
  const isValid = await verifyPassword(password, verifiedPasswordHash)
  if (!isValid) {
    return c.json({ error: 'Invalid email or password' }, 401, NO_STORE_AUTH_HEADERS)
  }

  // 3. Fail-closed JWT secret check & mint session tokens prior to atomic DB persistence
  const secret = c.env.JWT_SECRET
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    return c.json({ error: 'Authentication service misconfigured' }, 500, NO_STORE_AUTH_HEADERS)
  }

  const nowIso = new Date().toISOString()
  const sessionId = ulid()
  const payload = {
    sub: user.id,
    sid: sessionId,
    role: user.roleSlug,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 2, // 2 hours
  }
  const accessToken = await sign(payload, secret)

  // 4. Generate Refresh Token and atomically persist session ONLY if status is still active and password_hash is unchanged (LC-F04)
  const refreshToken = generateToken()
  const expiresAt = new Date()
  expiresAt.setDate(expiresAt.getDate() + 30) // 30 days
  const userAgent = c.req.header('user-agent') ?? null
  const ipAddress = c.req.header('x-real-ip') || c.req.header('cf-connecting-ip') || 'unknown'

  let batchRes: D1Result[]
  try {
    batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO wb_sessions (id, user_id, refresh_token, user_agent, ip_address, expires_at, created_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7
         WHERE EXISTS (
           SELECT 1 FROM wb_users
           WHERE id = ?2
             AND status = 'active'
             AND password_hash = ?8
         )`
      ).bind(sessionId, user.id, refreshToken, userAgent, ipAddress, expiresAt.toISOString(), nowIso, verifiedPasswordHash),
      c.env.DB.prepare(
        `UPDATE wb_users
         SET last_login_at = ?1
         WHERE id = ?2
           AND status = 'active'
           AND password_hash = ?3
           AND EXISTS (
             SELECT 1 FROM wb_sessions
             WHERE id = ?4 AND user_id = ?2
           )`
      ).bind(nowIso, user.id, verifiedPasswordHash, sessionId),
    ])
  } catch {
    return c.json({ error: 'Failed to create authenticated session' }, 500, NO_STORE_AUTH_HEADERS)
  }

  if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
    return c.json(
      { error: 'Invalid email or password', error_code: 'CREDENTIALS_CHANGED_CONCURRENTLY' },
      401,
      NO_STORE_AUTH_HEADERS
    )
  }

  // 5. Best-effort housekeeping for already-expired sessions (never invalidates active sessions)
  try {
    await db.delete(wbSessions).where(lt(wbSessions.expiresAt, nowIso))
  } catch {
    // Non-fatal housekeeping failure after committed login
  }

  return c.json({
    accessToken,
    refreshToken,
    user: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl: user.avatarUrl,
      role: user.roleSlug,
      roleName: user.roleName
    }
  }, 200, NO_STORE_AUTH_HEADERS)
})

authApp.post('/refresh-token', async (c) => {
  let body: any
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'Malformed JSON body' }, 400, NO_STORE_AUTH_HEADERS)
  }
  const refreshToken = typeof body?.refreshToken === 'string' ? body.refreshToken.trim() : ''

  if (!refreshToken) {
    return c.json({ error: 'Refresh token is required' }, 400, NO_STORE_AUTH_HEADERS)
  }

  const db = getDb(c.env.DB)

  // 1. Find session
  const sessionRecords = await db.select().from(wbSessions).where(eq(wbSessions.refreshToken, refreshToken)).limit(1)
  const session = sessionRecords[0]

  if (!session) {
    return c.json({ error: 'Invalid refresh token' }, 401, NO_STORE_AUTH_HEADERS)
  }

  const nowIso = new Date().toISOString()
  // 2. Check expiration (delete strictly if still expired and matching token)
  if (Date.parse(session.expiresAt) <= Date.parse(nowIso) || Number.isNaN(Date.parse(session.expiresAt))) {
    try {
      await c.env.DB.prepare(
        `DELETE FROM wb_sessions WHERE id = ?1 AND user_id = ?2 AND refresh_token = ?3 AND expires_at <= ?4`
      )
        .bind(session.id, session.userId, refreshToken, nowIso)
        .run()
    } catch {
      // Ignore cleanup error and fail closed with 401
    }
    return c.json({ error: 'Refresh token expired' }, 401, NO_STORE_AUTH_HEADERS)
  }

  // 3. Snapshot authoritative user status and password_hash
  const userRecords = await db.select({
    id: wbUsers.id,
    status: wbUsers.status,
    passwordHash: wbUsers.passwordHash,
    roleSlug: wbRoles.slug
  })
  .from(wbUsers)
  .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
  .where(eq(wbUsers.id, session.userId))
  .limit(1)

  const user = userRecords[0]
  if (!user || user.status !== 'active') {
    await c.env.DB.prepare(
      `DELETE FROM wb_sessions WHERE user_id = ?1 AND NOT EXISTS (SELECT 1 FROM wb_users WHERE id = ?1 AND status = 'active')`
    )
      .bind(session.userId)
      .run()
    return c.json({ error: 'Account is deactivated or not found' }, 403, NO_STORE_AUTH_HEADERS)
  }

  // 4. Fail-closed JWT secret check & generate replacement credentials BEFORE mutating wb_sessions
  const secret = c.env.JWT_SECRET
  if (!secret || typeof secret !== 'string' || secret.trim().length === 0) {
    return c.json({ error: 'Authentication service misconfigured' }, 500, NO_STORE_AUTH_HEADERS)
  }

  const newSessionId = ulid()
  const payload = {
    sub: user.id,
    sid: newSessionId,
    role: user.roleSlug,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 2, // 2 hours
  }
  const newAccessToken = await sign(payload, secret)
  const newRefreshToken = generateToken()
  const expiresAt = new Date(Date.parse(nowIso))
  expiresAt.setDate(expiresAt.getDate() + 30) // 30 days
  const userAgent = c.req.header('user-agent') ?? null
  const ipAddress = c.req.header('x-real-ip') || c.req.header('cf-connecting-ip') || 'unknown'

  // 5. Single indivisible atomic SQL rotation (LC-F04, D-LC-03):
  //    Updates id (invalidating old access JWT sid) and refresh_token (single-use consumption) in ONE statement,
  //    guarded on active user status and unchanged password_hash snapshot. Eliminates any delete-then-insert gap
  //    or replacement session surviving after concurrent /logout, /refresh-token, or /change-password.
  //    Note: Revocation applies to wb_sessions immediately; already-minted short-lived ES256 delegation JWTs
  //    remain governed by their separate bounded TTL / monotonic revocation_epoch (not claimed as global instant revocation).
  let rotateRes: D1Result
  try {
    rotateRes = await c.env.DB.prepare(
      `UPDATE wb_sessions
       SET id = ?1,
           refresh_token = ?2,
           user_agent = ?3,
           ip_address = ?4,
           expires_at = ?5,
           created_at = ?6
       WHERE id = ?7
         AND user_id = ?8
         AND refresh_token = ?9
         AND expires_at > ?6
         AND EXISTS (
           SELECT 1 FROM wb_users
           WHERE id = ?8
             AND status = 'active'
             AND password_hash = ?10
         )`
    )
      .bind(
        newSessionId,
        newRefreshToken,
        userAgent,
        ipAddress,
        expiresAt.toISOString(),
        nowIso,
        session.id,
        session.userId,
        refreshToken,
        user.passwordHash
      )
      .run()
  } catch {
    return c.json({ error: 'Session rotation failed' }, 500, NO_STORE_AUTH_HEADERS)
  }

  if (Number(rotateRes.meta?.changes ?? 0) !== 1) {
    return c.json(
      { error: 'Invalid, expired, revoked, or already rotated refresh token' },
      401,
      NO_STORE_AUTH_HEADERS
    )
  }

  return c.json({
    accessToken: newAccessToken,
    refreshToken: newRefreshToken
  }, 200, NO_STORE_AUTH_HEADERS)
})

/**
 * Server-side session revocation bound strictly to the authenticated human session `(sid, sub)` (F-FIN-02, D-LC-03).
 * Note: Already-minted short-lived ES256 delegation JWTs for downstream App Workers remain subject to their
 * separate bounded TTL (<= 60s) / monotonic revocation_epoch contract (not claimed as global instant revocation).
 */
authApp.post('/logout', authMiddleware, async (c) => {
  const userPayload = c.get('user')
  if (
    !userPayload ||
    userPayload.authType !== 'jwt' ||
    typeof userPayload.sid !== 'string' ||
    !userPayload.sid.trim()
  ) {
    return c.json(
      {
        success: false,
        error_code: 'HUMAN_SESSION_REQUIRED',
        error: 'Logout requires an active session-bound JWT (revoke API keys via /v1/admin/api-keys).',
      },
      403,
      NO_STORE_AUTH_HEADERS
    )
  }

  const delRes = await c.env.DB.prepare(`DELETE FROM wb_sessions WHERE id = ?1 AND user_id = ?2`)
    .bind(userPayload.sid, userPayload.sub)
    .run()
  const revoked = Number(delRes.meta?.changes ?? 0) === 1

  if (!revoked) {
    // Honest fail-closed response when this exact session was concurrently rotated or already revoked.
    // Never falsely report 200 success and never revoke unrelated sessions belonging to the same user.
    return c.json(
      {
        success: false,
        revoked: false,
        error_code: 'SESSION_ALREADY_ROTATED_OR_REVOKED',
        revokedSessionId: userPayload.sid,
        error: 'Session was concurrently rotated or already revoked; exact session revocation did not occur.',
      },
      409,
      NO_STORE_AUTH_HEADERS
    )
  }

  return c.json(
    {
      success: true,
      revoked: true,
      revokedSessionId: userPayload.sid,
      message: 'Session revoked server-side',
    },
    200,
    NO_STORE_AUTH_HEADERS
  )
})

authApp.get('/me', authMiddleware, async (c) => {
  const userPayload = c.get('user')
  const db = getDb(c.env.DB)

  const userRecords = await db.select({
    id: wbUsers.id,
    email: wbUsers.email,
    firstName: wbUsers.firstName,
    lastName: wbUsers.lastName,
    avatarUrl: wbUsers.avatarUrl,
    roleSlug: wbRoles.slug,
    roleName: wbRoles.name
  })
  .from(wbUsers)
  .leftJoin(wbRoles, eq(wbUsers.roleId, wbRoles.id))
  .where(eq(wbUsers.id, userPayload.sub))
  .limit(1)

  const user = userRecords[0]
  if (!user) {
    return c.json({ error: 'User not found' }, 404, NO_STORE_AUTH_HEADERS)
  }

  // Get permissions (include both role permissions and direct user overrides, matching RBAC middleware)
  let permSlugs: string[] = []
  
  if (user.roleSlug === 'owner') {
    const allPerms = await db.select({ slug: wbPermissions.slug }).from(wbPermissions)
    permSlugs = allPerms.map(p => p.slug)
  } else {
    const rolePerms = await db.select({ slug: wbPermissions.slug })
      .from(wbUsers)
      .innerJoin(wbRolePermissions, eq(wbUsers.roleId, wbRolePermissions.roleId))
      .innerJoin(wbPermissions, eq(wbRolePermissions.permissionId, wbPermissions.id))
      .where(eq(wbUsers.id, user.id))

    const directPerms = await db.select({ slug: wbPermissions.slug })
      .from(wbUserPermissions)
      .innerJoin(wbPermissions, eq(wbUserPermissions.permissionId, wbPermissions.id))
      .where(eq(wbUserPermissions.userId, user.id))

    const merged = new Set<string>()
    for (const p of rolePerms) merged.add(p.slug)
    for (const p of directPerms) merged.add(p.slug)
    permSlugs = Array.from(merged)
  }

  return c.json({
    user: {
      id: user.id,
      email: user.email,
      firstName: user.firstName,
      lastName: user.lastName,
      avatarUrl: user.avatarUrl,
      role: user.roleSlug,
      roleName: user.roleName
    },
    permissions: permSlugs
  }, 200, NO_STORE_AUTH_HEADERS)
})

authApp.post(
  '/update-profile',
  authMiddleware,
  createBodyLimitMiddleware({ maxBytes: 8 * 1024, mode: 'json', maxJsonDepth: 3, requireNonEmptyJson: true }),
  async (c) => {
    try {
      const userPayload = c.get('user')
      const body = await c.req.json()
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ success: false, error: 'Invalid profile payload' }, 400, NO_STORE_AUTH_HEADERS)
      }
      const firstName = typeof body.firstName === 'string' ? body.firstName.trim() : ''
      const lastName = typeof body.lastName === 'string' ? body.lastName.trim() : ''
      const avatarUrl = body.avatarUrl

      if (!firstName || !lastName || firstName.length > 100 || lastName.length > 100) {
        return c.json({ success: false, error: 'First name and last name are required (max 100 chars)' }, 400, NO_STORE_AUTH_HEADERS)
      }

      const updateData: { firstName: string; lastName: string; avatarUrl?: string | null } = { firstName, lastName }
      if (avatarUrl !== undefined) {
        if (avatarUrl === null || avatarUrl === '') {
          updateData.avatarUrl = null
        } else if (typeof avatarUrl === 'string' && avatarUrl.trim().length <= 512) {
          const trimmedAvatar = avatarUrl.trim()
          const safeRelative = trimmedAvatar.startsWith('/') && !trimmedAvatar.startsWith('//') && !trimmedAvatar.includes('..')
          let safeHttps = false
          if (!safeRelative) {
            try {
              const parsed = new URL(trimmedAvatar)
              safeHttps = parsed.protocol === 'https:' && !parsed.username && !parsed.password
            } catch {
              safeHttps = false
            }
          }
          if (!safeRelative && !safeHttps) {
            return c.json({ success: false, error: 'Invalid avatarUrl format' }, 400, NO_STORE_AUTH_HEADERS)
          }
          updateData.avatarUrl = trimmedAvatar
        } else {
          return c.json({ success: false, error: 'Invalid avatarUrl value' }, 400, NO_STORE_AUTH_HEADERS)
        }
      }

      const db = getDb(c.env.DB)
      await db.update(wbUsers).set(updateData).where(eq(wbUsers.id, userPayload.sub))

      return c.json({ success: true, message: 'Profile updated successfully' }, 200, NO_STORE_AUTH_HEADERS)
    } catch {
      return c.json({ success: false, error: 'Failed to update profile' }, 500, NO_STORE_AUTH_HEADERS)
    }
  }
)

authApp.post('/change-password', authMiddleware, async (c) => {
  try {
    const userPayload = c.get('user')
    if (
      !userPayload ||
      userPayload.authType !== 'jwt' ||
      typeof userPayload.sid !== 'string' ||
      !userPayload.sid.trim()
    ) {
      return c.json(
        { success: false, error_code: 'HUMAN_SESSION_REQUIRED', error: 'Password change requires an active human session' },
        403,
        NO_STORE_AUTH_HEADERS
      )
    }
    let body: any
    try {
      body = await c.req.json()
    } catch {
      return c.json({ error: 'Malformed JSON body' }, 400, NO_STORE_AUTH_HEADERS)
    }
    const currentPassword = typeof body?.currentPassword === 'string' ? body.currentPassword : ''
    const newPassword = typeof body?.newPassword === 'string' ? body.newPassword : ''

    if (!currentPassword || !newPassword) {
      return c.json({ error: 'Current and new password are required' }, 400, NO_STORE_AUTH_HEADERS)
    }

    if (newPassword.length < 8) {
      return c.json({ error: 'Password must be at least 8 characters' }, 400, NO_STORE_AUTH_HEADERS)
    }

    if (newPassword === currentPassword) {
      return c.json({ error: 'New password must differ from current password' }, 400, NO_STORE_AUTH_HEADERS)
    }

    const db = getDb(c.env.DB)
    const userRecords = await db
      .select({ passwordHash: wbUsers.passwordHash, status: wbUsers.status })
      .from(wbUsers)
      .where(eq(wbUsers.id, userPayload.sub))
      .limit(1)

    if (!userRecords.length) {
      return c.json({ error: 'User not found' }, 404, NO_STORE_AUTH_HEADERS)
    }

    const user = userRecords[0]
    if (user.status !== 'active') {
      return c.json({ error: 'Account is deactivated' }, 403, NO_STORE_AUTH_HEADERS)
    }

    const previousHash = user.passwordHash
    const isValid = await verifyPassword(currentPassword, previousHash)
    if (!isValid) {
      return c.json({ error: 'Incorrect current password' }, 400, NO_STORE_AUTH_HEADERS)
    }

    const { hashPassword } = await import('../../utils/crypto')
    const newHash = await hashPassword(newPassword)
    if (!newHash || newHash === previousHash) {
      return c.json({ error: 'Failed to derive distinct password hash' }, 500, NO_STORE_AUTH_HEADERS)
    }

    const nowIso = new Date().toISOString()
    // Single atomic D1 transaction (LC-F04, D-LC-03):
    // 1. Updates password_hash ONLY if user is still active, password_hash still matches the verified snapshot,
    //    and caller's session (sid, sub) still exists and is unexpired.
    // 2. Deletes ALL wb_sessions for user_id ONLY when step 1 updated password_hash to newHash.
    //    Any concurrent /login or /refresh-token holding previousHash fails its WHERE guard with zero inserted rows.
    //    Note: Already-minted short-lived ES256 delegation JWTs remain governed by their bounded TTL / revocation_epoch
    //    (not claimed as global immediate downstream delegation revocation).
    const batchRes = await c.env.DB.batch([
      c.env.DB.prepare(
        `UPDATE wb_users
         SET password_hash = ?1,
             updated_at = ?2
         WHERE id = ?3
           AND status = 'active'
           AND password_hash = ?4
           AND EXISTS (
             SELECT 1 FROM wb_sessions
             WHERE id = ?5
               AND user_id = ?3
               AND expires_at > ?2
           )`
      ).bind(newHash, nowIso, userPayload.sub, previousHash, userPayload.sid),
      c.env.DB.prepare(
        `DELETE FROM wb_sessions
         WHERE user_id = ?1
           AND EXISTS (
             SELECT 1 FROM wb_users
             WHERE id = ?1
               AND password_hash = ?2
           )`
      ).bind(userPayload.sub, newHash),
    ])

    if (Number(batchRes[0]?.meta?.changes ?? 0) !== 1) {
      return c.json(
        {
          success: false,
          error_code: 'SESSION_OR_CREDENTIALS_CHANGED',
          error: 'Password change aborted because the session was revoked/rotated or credentials changed concurrently.',
        },
        409,
        NO_STORE_AUTH_HEADERS
      )
    }

    return c.json(
      {
        success: true,
        sessionsRevoked: true,
        revokedSessionCount: Number(batchRes[1]?.meta?.changes ?? 0),
        message: 'Password changed and active sessions revoked',
      },
      200,
      NO_STORE_AUTH_HEADERS
    )
  } catch {
    return c.json({ success: false, error: 'Failed to change password' }, 500, NO_STORE_AUTH_HEADERS)
  }
})

export default authApp
